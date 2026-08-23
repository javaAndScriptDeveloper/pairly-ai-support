import { alertAngryCustomer, checkThresholdAlerts } from './alerts.js';
import { getConfig } from './config.js';
import {
  addMessage,
  claimPendingTickets,
  getCustomer,
  getMessages,
  getPlanFeatures,
  logAiRun,
  logEvent,
  reclaimStuckTickets,
  updateTicket,
} from './db.js';
import { buildHandoffPayload, decideEscalation } from './escalation.js';
import { classify, generateReply } from './gemini.js';
import { maybeFileBugIssue } from './github.js';
import { retrieveArticles } from './rag.js';
import type { ArticleContext, Message, Ticket } from './types.js';

/**
 * Asynchronous AI worker — the core loop.
 *
 *  - Self-scheduling `setTimeout` rather than `setInterval`: the next tick is
 *    armed only after the previous one finished, so slow Gemini calls can never
 *    stack overlapping cycles. Effective cadence = max(interval, cycle time).
 *  - Tickets are claimed atomically (pending -> ai_handling), which makes it
 *    safe to run several worker replicas. See claimPendingTickets().
 *  - A reaper returns tickets orphaned by a crash from ai_handling to pending.
 */

let running = false;
let ticks = 0;

export function startWorker(): void {
  if (running) return;
  running = true;
  console.log('[worker] started — polling for pending tickets');
  void loop();
}

export function stopWorker(): void {
  running = false;
}

async function loop(): Promise<void> {
  const cfg = await getConfig();
  const startedAt = Date.now();

  try {
    // Crash recovery, every 10th tick — cheap, and keeps a killed worker from
    // stranding tickets in ai_handling forever.
    if (ticks % 10 === 0) {
      const recovered = await reclaimStuckTickets(cfg.worker.stuck_after_ms);
      if (recovered) console.log(`[worker] reaped ${recovered} stuck ticket(s)`);
    }

    // Threshold alerts are about trends, not individual tickets, so they run on
    // a much slower cadence than the reaper — roughly once a minute at the
    // default 1s tick. Not awaited: a hung Telegram call must not stall the loop.
    if (ticks % 60 === 0) {
      void checkThresholdAlerts().catch(() => {});
    }
    ticks++;

    const tickets = await claimPendingTickets(cfg.worker.batch_size);
    if (tickets.length) {
      console.log(`[worker] claimed ${tickets.length} ticket(s)`);
      await Promise.allSettled(tickets.map((t) => processTicket(t)));
    }
  } catch (err) {
    console.error('[worker] cycle error:', err);
  }

  if (!running) return;
  const elapsed = Date.now() - startedAt;
  setTimeout(() => void loop(), Math.max(0, cfg.worker.poll_interval_ms - elapsed));
}

async function processTicket(ticket: Ticket): Promise<void> {
  const startedAt = Date.now();
  try {
    const cfg = await getConfig();
    const [account, messages] = await Promise.all([
      getCustomer(ticket.customer_id),
      getMessages(ticket.id),
    ]);

    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    if (!lastUser) {
      // Nothing to answer — release the ticket instead of losing it.
      await updateTicket(ticket.id, { status: 'pending' });
      return;
    }

    // The kill switch: send everything straight to a human, no AI involved.
    if (!cfg.ai.enabled) {
      await escalate(ticket, {
        reason: 'AI вимкнено конфігурацією',
        tier: cfg.escalation.default_tier,
        handoff: null,
      });
      return;
    }

    // History for repetition detection = everything before the message we are
    // answering. One ticket is one conversation.
    const priorHistory: Message[] = messages.filter(
      (m) => m.id !== lastUser.id && m.created_at <= lastUser.created_at,
    );

    // 1) Classify: intents, sentiment, repetition, data conflicts, confidence
    const cls = await classify(lastUser.content, priorHistory, account);

    // Product bugs reported through support are worth a GitHub issue, but that
    // is a side channel: fire-and-forget so neither latency nor a GitHub outage
    // touches the answer the customer is waiting for.
    maybeFileBugIssue({
      ticket,
      customer: account,
      classification: cls,
      lastUserMessage: lastUser.content,
    }).catch(() => {});

    // 2) Apply the mandatory escalation triggers (03_Pairly_Flow_Eskalatsii)
    const clarifyTurns = priorHistory.filter(
      (m) => m.role === 'assistant' && (m.meta as any)?.mode === 'clarify',
    ).length;
    const decision = decideEscalation({
      cls,
      userMessage: lastUser.content,
      account,
      clarifyTurns,
      cfg: cfg.escalation,
      minConfidence: cfg.ai.confidence_threshold,
      maxClarifyTurns: cfg.ai.max_clarify_turns,
    });

    // 3) Retrieve KB context. Done even when escalating outright: the generator
    //    is told not to answer, but the retrieved articles ride along in the AI
    //    trace so the human agent picks up the ticket already knowing which part
    //    of the knowledge base the question touches.
    const articles: ArticleContext[] = await retrieveArticles(
      lastUser.content,
      cls,
      account,
    );

    // 4) Generate the user-facing reply in Pairly's tone of voice
    const planFeatures = await getPlanFeatures(account?.plan ?? null);
    const reply = await generateReply({
      userMessage: lastUser.content,
      history: priorHistory,
      account,
      planFeatures,
      // An outright escalation must not restate the answer, so the generator
      // gets no articles even though we retrieved them for the handoff.
      articles: decision.mode === 'escalate_only' ? [] : articles,
      mode: decision.mode,
      escalationReason: decision.reason,
    });

    const articleIds = articles.map((a) => a.article_id);
    const message = await addMessage(ticket.id, 'assistant', reply, {
      meta: {
        mode: decision.mode,
        intents: cls.intents,
        sentiment: cls.sentiment,
        confidence: cls.confidence,
        articles: articleIds,
        escalated: decision.escalate,
        escalation_reason: decision.reason,
      },
    });

    await logAiRun({
      ticket_id: ticket.id,
      message_id: message.id,
      user_message: lastUser.content,
      detected_intents: cls.intents,
      sentiment: cls.sentiment,
      retrieved: articles.map((a) => ({
        article_id: a.article_id,
        title: a.title,
        score: a.score,
        matched_chunks: a.matched_chunks,
      })),
      decision: decision.mode,
      escalation_reason: decision.reason,
      confidence: cls.confidence,
      model: cfg.gemini.chat_model,
      latency_ms: Date.now() - startedAt,
      raw: { classification: cls },
    });

    const common = {
      intents: cls.intents,
      sentiment: cls.sentiment,
      ai_confidence: cls.confidence,
      first_response_at: ticket.first_response_at ?? new Date().toISOString(),
    };

    // 5) Clarify, resolve, or escalate
    if (decision.mode === 'clarify') {
      await updateTicket(ticket.id, { ...common, status: 'awaiting_user', ai_handled: true });
      await logEvent(ticket.id, 'ai_clarify', {
        from: 'ai_handling',
        to: 'awaiting_user',
        note: cls.intents.join(', '),
      });
      console.log(`[worker] ? clarify ${ticket.reference} (${cls.intents.join(', ')})`);
      return;
    }

    if (!decision.escalate) {
      await updateTicket(ticket.id, {
        ...common,
        status: 'resolved',
        ai_handled: true,
        resolved_at: new Date().toISOString(),
      });
      await logEvent(ticket.id, 'ai_resolved', {
        from: 'ai_handling',
        to: 'resolved',
        note: cls.intents.join(', '),
        payload: { articles: articleIds, confidence: cls.confidence },
      });
      console.log(`[worker] ✓ resolved ${ticket.reference} (${cls.intents.join(', ')})`);
      return;
    }

    const botActions =
      decision.mode === 'answer_then_escalate'
        ? `Надано ${account?.billing_platform ?? '—'} cancellation steps; решту питання передано в Support. Використані статті: ${articleIds.join(', ') || '—'}.`
        : 'Рішення по суті не надавалося; діалог одразу передано в Support з контекстом.';

    await escalate(
      ticket,
      {
        reason: decision.reason ?? 'Ескалація',
        tier: decision.tier,
        handoff: buildHandoffPayload(ticket, account, cls, botActions),
      },
      common,
    );
    console.log(
      `[worker] ↑ escalated ${ticket.reference} → Tier ${decision.tier} (${decision.reason})`,
    );

    // Ping the on-call channel about the escalations a human should look at
    // first. Fire-and-forget on purpose: the ticket is already safely escalated
    // in the database, and Telegram is not allowed to fail that.
    alertAngryCustomer({
      ticket: { ...ticket, tier: decision.tier },
      customer: account,
      sentiment: cls.sentiment,
      intents: cls.intents,
      escalationReason: decision.reason,
      userMessage: lastUser.content,
    }).catch(() => {});
  } catch (err) {
    console.error(`[worker] failed on ${ticket.reference}:`, err);
    await handleFailure(ticket, err);
  }
}

async function escalate(
  ticket: Ticket,
  opts: { reason: string; tier: number; handoff: ReturnType<typeof buildHandoffPayload> | null },
  common: Record<string, unknown> = {},
): Promise<void> {
  await updateTicket(ticket.id, {
    ...common,
    status: 'escalated',
    tier: opts.tier,
    escalation_reason: opts.reason,
    handoff: opts.handoff,
    ai_handled: false,
  });
  await logEvent(ticket.id, 'escalated', {
    from: 'ai_handling',
    to: 'escalated',
    note: opts.reason,
    payload: { tier: opts.tier },
  });
}

/**
 * Transient failures (a Gemini timeout) go back to the queue. After three
 * strikes the ticket goes to a human rather than looping forever.
 */
const MAX_ATTEMPTS = 3;
const attempts = new Map<string, number>();

async function handleFailure(ticket: Ticket, err: unknown): Promise<void> {
  const n = (attempts.get(ticket.id) ?? 0) + 1;
  attempts.set(ticket.id, n);
  const message = err instanceof Error ? err.message : String(err);

  try {
    if (n >= MAX_ATTEMPTS) {
      attempts.delete(ticket.id);
      const cfg = await getConfig();
      await updateTicket(ticket.id, {
        status: 'escalated',
        tier: cfg.escalation.default_tier,
        escalation_reason: 'Технічна помилка AI — потрібен живий агент',
        ai_handled: false,
      });
      await logEvent(ticket.id, 'ai_error', {
        to: 'escalated',
        note: message.slice(0, 500),
        payload: { attempts: n },
      });
    } else {
      await updateTicket(ticket.id, { status: 'pending' });
      await logEvent(ticket.id, 'ai_error', {
        to: 'pending',
        note: message.slice(0, 500),
        payload: { attempts: n },
      });
    }
  } catch {
    /* best effort — the reaper will pick it up */
  }
}
