import type { EscalationConfig } from './config.js';
import type {
  Classification,
  Customer,
  HandoffPayload,
  Sentiment,
  Ticket,
} from './types.js';

/**
 * Escalation engine — a 1:1 implementation of the pseudologic in
 * 03_Pairly_Flow_Eskalatsii_UA.docx:
 *
 *   IF cancel_subscription присутній:
 *       дати відповідь про cancellation (billing_platform + subscription_status)
 *   IF refund_request OR charge_dispute:            escalate = true
 *   ELSE IF same_normalized_intent_count >= 2:      escalate = true
 *   ELSE IF sentiment in {frustrated, angry}:       escalate = true
 *   ELSE IF low confidence OR data missing/conflict: escalate = true
 *   ELSE IF cancel_subscription AND another_intent: escalate = true
 *   ELSE:                                           escalate = false
 *
 * Deliberately deterministic: the mandatory triggers are the part of the brief
 * that must never depend on the model's mood. The reasons stay in Ukrainian,
 * matching the flow doc, so agents see the vocabulary they were trained on.
 */

export type EscalationMode =
  | 'answer'
  | 'clarify'
  | 'answer_then_escalate'
  | 'escalate_only';

export interface EscalationDecision {
  escalate: boolean;
  mode: EscalationMode;
  reason: string | null;
  /** Tier the ticket should land on. Only meaningful when escalate is true. */
  tier: number;
}

const REASON_LABELS: Record<string, string> = {
  refund_request: 'Refund request',
  charge_dispute: 'Оскарження списання',
  report_user: 'Скарга на користувача',
  safety_report: 'Скарга на користувача',
  deletion_status: 'Статус data deletion потребує Support',
  identity_change: 'Identity field потребує Support',
  provider_data_conflict: 'Суперечливі дані провайдера й акаунта',
  legal: 'Юридичний запит',
};

/** Tier from the config map, falling back to the configured default. */
function tierFor(intents: string[], cfg: EscalationConfig): number {
  const tiers = intents
    .map((i) => cfg.intent_tier_map[i])
    .filter((t): t is number => typeof t === 'number');
  // Highest tier wins — a refund bundled with a legal question goes to Tier 3.
  return tiers.length ? Math.max(...tiers) : cfg.default_tier;
}

/** Subscription intents that cannot be answered without an actual subscription. */
const SUBSCRIPTION_INTENTS = [
  'cancel_subscription',
  'subscription_end_date',
  'access_after_cancel',
];

export interface DecisionInput {
  cls: Classification;
  userMessage: string;
  account: Customer | null;
  /** How many clarifying questions the AI already asked on this ticket. */
  clarifyTurns: number;
  cfg: EscalationConfig;
  minConfidence: number;
  maxClarifyTurns: number;
}

export function decideEscalation(input: DecisionInput): EscalationDecision {
  const { cls, userMessage, account, cfg, minConfidence } = input;
  const intents = cls.intents as string[];
  const hasCancel = intents.includes('cancel_subscription');
  const otherIntents = intents.filter((i) => i !== 'cancel_subscription');
  const tier = tierFor(intents, cfg);
  const frustrated = cfg.sentiment_escalate.includes(cls.sentiment);

  // 1. Intents that always need a human — refund, charge dispute, safety
  //    reports, legal. Never approve or deny a refund. When cancellation is
  //    also present, the cancellation part is answered first.
  const alwaysEscalate = intents.filter((i) =>
    cfg.always_escalate_intents.includes(i),
  );
  if (alwaysEscalate.length) {
    const label = REASON_LABELS[alwaysEscalate[0]] ?? alwaysEscalate[0];
    return {
      escalate: true,
      mode: hasCancel ? 'answer_then_escalate' : 'escalate_only',
      reason: frustrated ? `${label} + frustration` : label,
      tier,
    };
  }

  // 2. Explicit request for a human — don't argue, just hand off.
  const lowered = userMessage.toLowerCase();
  if (cfg.human_request_patterns.some((p) => lowered.includes(p.toLowerCase()))) {
    return {
      escalate: true,
      mode: 'escalate_only',
      reason: 'Користувач просить живого агента',
      tier,
    };
  }

  // 3. Same unresolved request asked a second time — never send the same KB
  //    answer a third time.
  if (cls.is_repeat_of_unresolved) {
    return {
      escalate: true,
      mode: 'escalate_only',
      reason: 'Той самий невирішений запит повторено двічі',
      tier,
    };
  }

  // 4. Frustration or anger — acknowledge once and hand off, even when the
  //    underlying question is answerable.
  if (frustrated) {
    return {
      escalate: true,
      // Angry *about a cancellation*: still give the correct direction first.
      mode: hasCancel ? 'answer_then_escalate' : 'escalate_only',
      reason: 'Користувач роздратований/злий',
      tier,
    };
  }

  // 5. A subscription question against an account that has no subscription is
  //    not an escalation — the flow says state it plainly and ask one specific
  //    question (did you subscribe on another account or platform?). Bounded by
  //    ai.max_clarify_turns so it can never loop.
  const needsSubscription = intents.some((i) => SUBSCRIPTION_INTENTS.includes(i));
  const noSubscription =
    !account?.subscription_status || account.subscription_status === 'NONE';
  if (
    needsSubscription &&
    noSubscription &&
    !cls.data_conflict &&
    input.clarifyTurns < input.maxClarifyTurns
  ) {
    return { escalate: false, mode: 'clarify', reason: null, tier: cfg.default_tier };
  }

  // 6. Missing or contradictory account data, or low confidence — don't guess.
  if (cls.data_conflict) {
    return {
      escalate: true,
      mode: 'escalate_only',
      reason: 'Дані акаунта та провайдера суперечливі або відсутні',
      tier,
    };
  }
  if (cls.confidence < minConfidence) {
    return {
      escalate: true,
      mode: 'escalate_only',
      reason: 'Низька впевненість — проблема не вирішена ботом',
      tier,
    };
  }

  // 7. Cancellation plus any other intent — resolve the cancellation, hand off
  //    the rest.
  if (hasCancel && otherIntents.length > 0) {
    return {
      escalate: true,
      mode: 'answer_then_escalate',
      reason: 'Cancellation + інший intent',
      tier,
    };
  }

  return { escalate: false, mode: 'answer', reason: null, tier: cfg.default_tier };
}

/**
 * Handoff payload — the exact field set required by the flow doc so the user
 * never has to repeat themselves to the human agent.
 */
export function buildHandoffPayload(
  ticket: Ticket,
  account: Customer | null,
  cls: Classification,
  botActions: string,
): HandoffPayload {
  const lastCharge =
    account?.last_charge_date && account?.last_charge_amount != null
      ? `${account.last_charge_date} • ${account.currency ?? 'EUR'} ${account.last_charge_amount}`
      : null;

  return {
    user_id: account?.external_id ?? null,
    ticket_reference: ticket.reference,
    detected_intents: cls.intents,
    billing_platform: account?.billing_platform ?? null,
    subscription_status: account?.subscription_status ?? null,
    auto_renew: account?.auto_renew ?? null,
    subscription_period_end: account?.subscription_period_end ?? null,
    last_charge: lastCharge,
    sentiment: cls.sentiment as Sentiment,
    bot_actions: botActions,
    user_request_summary: cls.user_request_summary,
  };
}
