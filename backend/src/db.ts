import { createClient } from '@supabase/supabase-js';
import type {
  Agent,
  ChunkMatch,
  Customer,
  HandoffPayload,
  Message,
  Role,
  SupportTier,
  Ticket,
  TicketStatus,
} from './types.js';

// ---------------------------------------------------------------------------
// Live schema table names. Verified against the running
// database — these are real table names, not assumptions.
// ---------------------------------------------------------------------------
export const TABLES = {
  tickets: 'tickets',
  messages: 'messages',
  events: 'ticket_events',
  aiRuns: 'ai_runs',
  customers: 'customers',
  agents: 'agents',
  tiers: 'support_tiers',
  statuses: 'ticket_statuses',
  planFeatures: 'plan_features',
  config: 'support_config',
  kbArticles: 'kb_articles',
  kbChunks: 'kb_chunks',
} as const;

export const RPC = {
  matchChunks: 'match_kb_chunks',
} as const;

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  throw new Error(
    'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (see .env.example)',
  );
}

/**
 * Service-role client. RLS is currently disabled on every table in this
 * project, so this key is the only thing standing between the database and the
 * outside world — it must stay server-side and never reach the browser bundle.
 */
export const supabase = createClient(url, key, {
  auth: { persistSession: false },
});

// ---------------------------------------------------------------------------
// Ticket claiming
// ---------------------------------------------------------------------------

/**
 * Atomically claim up to `limit` pending tickets by flipping them to
 * `ai_handling`.
 *
 * The `.eq('status','pending')` guard makes the UPDATE a single atomic
 * statement: under READ COMMITTED, Postgres takes a row lock and re-evaluates
 * the predicate after each wait, so a ticket another worker already claimed
 * simply drops out of the result. Only the rows returned here belong to us,
 * which is what keeps a ticket that takes longer than one tick from being
 * processed twice.
 */
export async function claimPendingTickets(limit: number): Promise<Ticket[]> {
  const { data: pending, error: selErr } = await supabase
    .from(TABLES.tickets)
    .select('id')
    .eq('status', 'pending')
    .order('created_at', { ascending: true })
    .limit(limit);
  if (selErr) throw selErr;
  if (!pending?.length) return [];

  const { data, error } = await supabase
    .from(TABLES.tickets)
    .update({ status: 'ai_handling' })
    .in('id', pending.map((r) => r.id))
    .eq('status', 'pending')
    .select();
  if (error) throw error;
  return (data ?? []) as Ticket[];
}

/**
 * Recovers tickets orphaned by a worker crash. Safe because the `tickets_touch`
 * trigger keeps `updated_at` fresh on every write.
 */
export async function reclaimStuckTickets(olderThanMs: number): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();
  const { data, error } = await supabase
    .from(TABLES.tickets)
    .update({ status: 'pending' })
    .eq('status', 'ai_handling')
    .lt('updated_at', cutoff)
    .select('id');
  if (error) throw error;
  return data?.length ?? 0;
}

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

export async function getCustomer(id: string | null): Promise<Customer | null> {
  if (!id) return null;
  const { data, error } = await supabase
    .from(TABLES.customers)
    .select('*')
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  return data as Customer | null;
}

/** Resolves the dataset key ("U014") to the customers row. */
export async function getCustomerByExternalId(
  externalId: string,
): Promise<Customer | null> {
  const { data, error } = await supabase
    .from(TABLES.customers)
    .select('*')
    .eq('external_id', externalId)
    .maybeSingle();
  if (error) throw error;
  return data as Customer | null;
}

export async function getPlanFeatures(
  plan: string | null,
): Promise<Record<string, unknown> | null> {
  if (!plan) return null;
  const { data, error } = await supabase
    .from(TABLES.planFeatures)
    .select('features')
    .eq('plan', plan)
    .maybeSingle();
  if (error) throw error;
  return (data?.features as Record<string, unknown>) ?? null;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export async function getMessages(ticketId: string): Promise<Message[]> {
  const { data, error } = await supabase
    .from(TABLES.messages)
    .select('*')
    .eq('ticket_id', ticketId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return (data ?? []) as Message[];
}

export async function addMessage(
  ticketId: string,
  role: Role,
  content: string,
  opts: { agentId?: string | null; meta?: Record<string, unknown> } = {},
): Promise<Message> {
  const { data, error } = await supabase
    .from(TABLES.messages)
    .insert({
      ticket_id: ticketId,
      role,
      agent_id: opts.agentId ?? null,
      content,
      meta: opts.meta ?? {},
    })
    .select()
    .single();
  if (error) throw error;
  return data as Message;
}

// ---------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------

export type TicketPatch = Partial<
  Pick<
    Ticket,
    | 'status'
    | 'tier'
    | 'assigned_agent_id'
    | 'intents'
    | 'sentiment'
    | 'escalation_reason'
    | 'ai_confidence'
    | 'ai_handled'
    | 'subject'
    | 'first_response_at'
    | 'resolved_at'
  >
> & { handoff?: HandoffPayload | null };

/** `updated_at` is maintained by the tickets_touch trigger — never set here. */
export async function updateTicket(id: string, patch: TicketPatch): Promise<Ticket> {
  const { data, error } = await supabase
    .from(TABLES.tickets)
    .update(patch)
    .eq('id', id)
    .select()
    .single();
  if (error) throw error;
  return data as Ticket;
}

export async function getTicket(id: string): Promise<Ticket | null> {
  const { data, error } = await supabase
    .from(TABLES.tickets)
    .select('*')
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  return data as Ticket | null;
}

export async function createTicket(
  customerId: string,
  subject: string,
): Promise<Ticket> {
  const { data, error } = await supabase
    .from(TABLES.tickets)
    .insert({ customer_id: customerId, subject, status: 'pending' })
    .select()
    .single();
  if (error) throw error;
  return data as Ticket;
}

/**
 * The most recent ticket of this customer that the AI may continue. Escalated
 * and in_progress tickets belong to a human and are deliberately excluded — a
 * follow-up there must not be pulled back into the AI loop.
 */
export async function findContinuableTicket(
  customerId: string,
): Promise<Ticket | null> {
  const { data, error } = await supabase
    .from(TABLES.tickets)
    .select('*')
    .eq('customer_id', customerId)
    .in('status', ['pending', 'ai_handling', 'awaiting_user', 'resolved'])
    .order('last_message_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data as Ticket | null;
}

/** Latest open ticket of this customer regardless of who owns it. */
export async function findOpenTicket(customerId: string): Promise<Ticket | null> {
  const { data, error } = await supabase
    .from(TABLES.tickets)
    .select('*')
    .eq('customer_id', customerId)
    .not('status', 'in', '("resolved","closed")')
    .order('last_message_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data as Ticket | null;
}

export async function listTickets(statuses: TicketStatus[]): Promise<Ticket[]> {
  const { data, error } = await supabase
    .from(TABLES.tickets)
    .select('*')
    .in('status', statuses)
    .order('last_message_at', { ascending: false });
  if (error) throw error;
  return (data ?? []) as Ticket[];
}

export async function getCustomersByIds(ids: string[]): Promise<Map<string, Customer>> {
  if (!ids.length) return new Map();
  const { data, error } = await supabase
    .from(TABLES.customers)
    .select('*')
    .in('id', ids);
  if (error) throw error;
  return new Map((data ?? []).map((c) => [c.id as string, c as Customer]));
}

// ---------------------------------------------------------------------------
// Audit trail — ticket_events and ai_runs were never written before
// ---------------------------------------------------------------------------

export async function logEvent(
  ticketId: string,
  type: string,
  opts: {
    actorType?: string;
    actorId?: string | null;
    actorName?: string | null;
    from?: string | null;
    to?: string | null;
    note?: string | null;
    payload?: Record<string, unknown>;
  } = {},
): Promise<void> {
  const { error } = await supabase.from(TABLES.events).insert({
    ticket_id: ticketId,
    type,
    actor_type: opts.actorType ?? 'ai',
    actor_id: opts.actorId ?? null,
    actor_name: opts.actorName ?? null,
    from_value: opts.from ?? null,
    to_value: opts.to ?? null,
    note: opts.note ?? null,
    payload: opts.payload ?? {},
  });
  if (error) console.error('[db] logEvent failed:', error.message);
}

export interface AiRunRecord {
  ticket_id: string;
  message_id: string | null;
  user_message: string;
  detected_intents: string[];
  sentiment: string | null;
  retrieved: unknown;
  decision: string;
  escalation_reason: string | null;
  confidence: number | null;
  model: string;
  latency_ms: number;
  raw: unknown;
}

export async function logAiRun(run: AiRunRecord): Promise<void> {
  const { error } = await supabase.from(TABLES.aiRuns).insert(run);
  if (error) console.error('[db] logAiRun failed:', error.message);
}

export async function getAiRuns(ticketId: string): Promise<unknown[]> {
  const { data, error } = await supabase
    .from(TABLES.aiRuns)
    .select('*')
    .eq('ticket_id', ticketId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data ?? [];
}

export async function getEvents(ticketId: string): Promise<unknown[]> {
  const { data, error } = await supabase
    .from(TABLES.events)
    .select('*')
    .eq('ticket_id', ticketId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data ?? [];
}

// ---------------------------------------------------------------------------
// Agents & tiers — real tables, not hardcoded application state
// ---------------------------------------------------------------------------

export async function listAgents(): Promise<Agent[]> {
  const { data, error } = await supabase
    .from(TABLES.agents)
    .select('*')
    .eq('is_active', true)
    .order('tier', { ascending: true });
  if (error) throw error;
  return (data ?? []) as Agent[];
}

export async function getAgent(id: string): Promise<Agent | null> {
  const { data, error } = await supabase
    .from(TABLES.agents)
    .select('*')
    .eq('id', id)
    .maybeSingle();
  if (error) throw error;
  return data as Agent | null;
}

export async function listTiers(): Promise<SupportTier[]> {
  const { data, error } = await supabase
    .from(TABLES.tiers)
    .select('*')
    .order('tier', { ascending: true });
  if (error) throw error;
  return (data ?? []) as SupportTier[];
}

export async function listStatuses(): Promise<unknown[]> {
  const { data, error } = await supabase
    .from(TABLES.statuses)
    .select('*')
    .order('sort_order', { ascending: true });
  if (error) throw error;
  return data ?? [];
}

// ---------------------------------------------------------------------------
// Knowledge base
// ---------------------------------------------------------------------------

/**
 * Hybrid retrieval: RRF fusion of pgvector cosine distance and full-text
 * search, implemented by the existing `match_kb_chunks` RPC.
 */
export async function matchKbChunks(params: {
  queryText: string;
  embedding: number[];
  matchCount: number;
  rrfK: number;
  vectorWeight: number;
  keywordWeight: number;
  filterIntents: string[] | null;
}): Promise<ChunkMatch[]> {
  const { data, error } = await supabase.rpc(RPC.matchChunks, {
    query_text: params.queryText,
    query_embedding: params.embedding,
    match_count: params.matchCount,
    rrf_k: params.rrfK,
    vector_weight: params.vectorWeight,
    keyword_weight: params.keywordWeight,
    filter_intents: params.filterIntents,
  });
  if (error) throw error;
  return (data ?? []) as ChunkMatch[];
}

export async function getArticles(articleIds: string[]) {
  if (!articleIds.length) return [];
  const { data, error } = await supabase
    .from(TABLES.kbArticles)
    .select('article_id, title, category, content, escalation, intents, platforms')
    .in('article_id', articleIds)
    .eq('is_active', true);
  if (error) throw error;
  return data ?? [];
}
