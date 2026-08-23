// Domain types mirroring the LIVE Supabase schema.
// Table/column names verified against the running database, not assumed.

/** Keys of the `ticket_statuses` table (FK target of tickets.status). */
export type TicketStatus =
  | 'pending'
  | 'ai_handling'
  | 'awaiting_user'
  | 'escalated'
  | 'in_progress'
  | 'resolved'
  | 'closed';

/** `messages.role` */
export type Role = 'user' | 'assistant' | 'agent' | 'system';

export type Sentiment = 'neutral' | 'confused' | 'frustrated' | 'angry';

/** Intents from the Test_Queries sheet + kb_articles.intents metadata. */
export type Intent =
  | 'cancel_subscription'
  | 'check_subscription_status'
  | 'subscription_end_date'
  | 'access_after_cancel'
  | 'plan_features'
  | 'refund_request'
  | 'charge_dispute'
  | 'delete_account'
  | 'delete_data'
  | 'deletion_status'
  | 'unmatch_user'
  | 'report_user'
  | 'manage_filters'
  | 'update_profile'
  | 'identity_change'
  | 'photo_upload_failed'
  | 'manage_notifications'
  | 'login_help'
  | 'provider_data_conflict'
  | 'other';

/** A row of `customers`. `external_id` is the dataset key ("U014"). */
export interface Customer {
  id: string;
  external_id: string;
  first_name: string | null;
  email: string | null;
  current_device: string | null;
  billing_platform: 'Apple' | 'Google Play' | 'Web' | 'None' | null;
  plan: 'Free' | 'Premium' | 'Premium Plus' | null;
  subscription_status:
    | 'ACTIVE_RENEWS'
    | 'ACTIVE_CANCELED'
    | 'EXPIRED'
    | 'PAYMENT_RETRY'
    | 'NONE'
    | null;
  auto_renew: boolean | null;
  subscription_start_date: string | null;
  subscription_period_end: string | null;
  last_charge_date: string | null;
  last_charge_amount: number | null;
  currency: string | null;
  boosts_remaining: number | null;
  super_likes_remaining: number | null;
  advanced_filters_enabled: boolean | null;
  priority_likes_enabled: boolean | null;
  incognito_enabled: boolean | null;
  account_status: string | null;
  notes: string | null;
}

/** A row of `tickets`. */
export interface Ticket {
  id: string;
  reference: string;
  customer_id: string;
  subject: string;
  status: TicketStatus;
  priority: string;
  tier: number | null;
  assigned_agent_id: string | null;
  channel: string;
  intents: string[];
  sentiment: Sentiment | null;
  ai_handled: boolean;
  ai_confidence: number | null;
  escalation_reason: string | null;
  handoff: HandoffPayload | null;
  first_response_at: string | null;
  resolved_at: string | null;
  last_message_at: string;
  created_at: string;
  updated_at: string;
}

/** A row of `messages`. */
export interface Message {
  id: string;
  ticket_id: string;
  role: Role;
  agent_id: string | null;
  content: string;
  meta: Record<string, unknown>;
  created_at: string;
}

/** A row of `agents`. */
export interface Agent {
  id: string;
  full_name: string;
  email: string;
  tier: number;
  role: string;
  avatar_hue: number;
  is_active: boolean;
}

/** A row of `support_tiers`. */
export interface SupportTier {
  tier: number;
  name: string;
  description: string | null;
  can_route_to: number[];
}

/** One row returned by the `match_kb_chunks` RPC. */
export interface ChunkMatch {
  chunk_id: string;
  article_id: string;
  title: string;
  category: string | null;
  chunk_index: number;
  heading: string | null;
  content: string;
  intents: string[];
  platforms: string[];
  escalation: string | null;
  vector_score: number;
  score: number;
}

/**
 * A retrieved chunk expanded to its full article. Chunks are ~900 chars and
 * split the "Коли ескалювати" sections into low-ranking tail chunks, so the
 * generator is always given the whole article of a matched chunk.
 */
export interface ArticleContext {
  article_id: string;
  title: string;
  category: string | null;
  content: string;
  escalation: string | null;
  score: number;
  matched_chunks: number[];
}

/** Handoff payload — fields mandated by 03_Pairly_Flow_Eskalatsii_UA.docx */
export interface HandoffPayload {
  user_id: string | null;
  ticket_reference: string;
  detected_intents: string[];
  billing_platform: string | null;
  subscription_status: string | null;
  auto_renew: boolean | null;
  subscription_period_end: string | null;
  last_charge: string | null; // "2026-08-08 • EUR 24.99"
  sentiment: Sentiment;
  bot_actions: string;
  user_request_summary: string;
}

/** Structured classification returned by Gemini for each user message. */
export interface Classification {
  intents: Intent[];
  sentiment: Sentiment;
  /** Same normalized intent already asked & unresolved on this ticket. */
  is_repeat_of_unresolved: boolean;
  /** Account data needed to answer is missing or contradicts the user. */
  data_conflict: boolean;
  confidence: number; // 0..1 that the AI can resolve without a human
  user_request_summary: string; // Ukrainian, one sentence
}
