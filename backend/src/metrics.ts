import { getConfig } from './config.js';
import { supabase, TABLES } from './db.js';
import type { TicketStatus } from './types.js';

/**
 * Operational metrics for the dashboard.
 *
 * Deliberately four queries, not one per bucket: the whole window is pulled
 * once and bucketed in memory. Support volumes here are in the hundreds, so a
 * round trip per five-minute slot would cost far more than the aggregation
 * itself — and it would put a `GROUP BY date_trunc` into application code that
 * would then need a migration every time the bucket size changes.
 */

export type MetricsWindow = '1h' | '24h' | '7d';

export interface Metrics {
  generated_at: string;
  window: MetricsWindow;
  totals: {
    tickets: number;
    ai_resolved: number;
    escalated: number;
    awaiting_user: number;
    open_now: number;
    ai_resolution_rate: number;
    escalation_rate: number;
  };
  latency: {
    avg_first_response_ms: number | null;
    p50_resolution_ms: number | null;
    p90_resolution_ms: number | null;
    avg_ai_latency_ms: number | null;
  };
  volume: Array<{ bucket: string; count: number; escalated: number }>;
  intents: Array<{ intent: string; count: number }>;
  sentiment: Array<{ sentiment: string; count: number }>;
  escalation_reasons: Array<{ reason: string; count: number }>;
  tiers: Array<{ tier: number; count: number }>;
  confidence: { avg: number | null; below_threshold: number };
}

/** Statuses that mean "someone is still waiting on us". */
const OPEN_STATUSES: TicketStatus[] = [
  'pending',
  'ai_handling',
  'awaiting_user',
  'escalated',
  'in_progress',
];

const WINDOWS: Record<MetricsWindow, { spanMs: number; bucketMs: number }> = {
  '1h': { spanMs: 60 * 60_000, bucketMs: 5 * 60_000 },
  '24h': { spanMs: 24 * 60 * 60_000, bucketMs: 60 * 60_000 },
  '7d': { spanMs: 7 * 24 * 60 * 60_000, bucketMs: 24 * 60 * 60_000 },
};

export function isMetricsWindow(v: unknown): v is MetricsWindow {
  return v === '1h' || v === '24h' || v === '7d';
}

/** Row shapes we actually select — narrower than Ticket, so the query is cheap. */
interface WindowTicket {
  id: string;
  status: TicketStatus;
  tier: number | null;
  intents: string[] | null;
  sentiment: string | null;
  escalation_reason: string | null;
  ai_handled: boolean | null;
  created_at: string;
  first_response_at: string | null;
  resolved_at: string | null;
}

export async function getMetrics(window: MetricsWindow): Promise<Metrics> {
  const cfg = await getConfig();
  const { spanMs, bucketMs } = WINDOWS[window];

  // The window is snapped to bucket boundaries so the chart's first and last
  // columns are whole buckets and `volume` sums back to `totals.tickets`.
  const now = Date.now();
  const endMs = Math.floor(now / bucketMs) * bucketMs + bucketMs;
  const startMs = endMs - spanMs;
  const since = new Date(startMs).toISOString();

  const [created, resolved, openNow, runs] = await Promise.all([
    selectTickets('created_at', since),
    selectTickets('resolved_at', since),
    countTickets(OPEN_STATUSES),
    selectAiRuns(since),
  ]);

  // A ticket counts as escalated once it has a reason, even after a human took
  // it over and moved it to in_progress/resolved — otherwise the escalation
  // rate would silently drop as agents work through the queue.
  const escalated = created.filter((t) => !!t.escalation_reason);
  const tickets = created.length;
  const aiResolved = resolved.filter((t) => t.ai_handled === true).length;

  const firstResponseDurations = created
    .filter((t) => t.first_response_at)
    .map((t) => ms(t.created_at, t.first_response_at!));
  const resolutionDurations = resolved
    .map((t) => ms(t.created_at, t.resolved_at!))
    .sort((a, b) => a - b);

  const threshold = cfg.ai.confidence_threshold;
  const confidences = runs
    .map((r) => (r.confidence == null ? null : Number(r.confidence)))
    .filter((c): c is number => c != null && Number.isFinite(c));

  return {
    generated_at: new Date().toISOString(),
    window,
    totals: {
      tickets,
      ai_resolved: aiResolved,
      escalated: escalated.length,
      awaiting_user: created.filter((t) => t.status === 'awaiting_user').length,
      open_now: openNow,
      ai_resolution_rate: ratio(aiResolved, tickets),
      escalation_rate: ratio(escalated.length, tickets),
    },
    latency: {
      avg_first_response_ms: avg(firstResponseDurations),
      p50_resolution_ms: percentile(resolutionDurations, 0.5),
      p90_resolution_ms: percentile(resolutionDurations, 0.9),
      avg_ai_latency_ms: avg(
        runs
          .map((r) => Number(r.latency_ms))
          .filter((n) => Number.isFinite(n) && n >= 0),
      ),
    },
    volume: buildVolume(created, startMs, endMs, bucketMs),
    intents: topN(
      tally(created.flatMap((t) => t.intents ?? [])),
      10,
    ).map(([intent, count]) => ({ intent, count })),
    sentiment: topN(
      tally(created.map((t) => t.sentiment).filter((s): s is string => !!s)),
      Infinity,
    ).map(([sentiment, count]) => ({ sentiment, count })),
    escalation_reasons: topN(
      tally(escalated.map((t) => t.escalation_reason!)),
      8,
    ).map(([reason, count]) => ({ reason, count })),
    tiers: [
      ...tally(escalated.map((t) => String(t.tier ?? cfg.escalation.default_tier))),
    ]
      .map(([tier, count]) => ({ tier: Number(tier), count }))
      .sort((a, b) => a.tier - b.tier),
    confidence: {
      // Not rounded to whole units like the latencies — confidence is 0..1.
      avg: mean(confidences, 3),
      below_threshold: confidences.filter((c) => c < threshold).length,
    },
  };
}

// ---------------------------------------------------------------------------
// Queries — kept here rather than in db.ts to keep the blast radius small
// ---------------------------------------------------------------------------

const TICKET_COLUMNS =
  'id, status, tier, intents, sentiment, escalation_reason, ai_handled, created_at, first_response_at, resolved_at';

/** PostgREST caps unbounded selects; ask for more than a busy week could hold. */
const ROW_CAP = 10_000;

/** `resolved_at` is NULL for open tickets, so gte() also does the IS NOT NULL. */
async function selectTickets(
  column: 'created_at' | 'resolved_at',
  since: string,
): Promise<WindowTicket[]> {
  const { data, error } = await supabase
    .from(TABLES.tickets)
    .select(TICKET_COLUMNS)
    .gte(column, since)
    .limit(ROW_CAP);
  if (error) throw error;
  return (data ?? []) as unknown as WindowTicket[];
}

async function countTickets(statuses: TicketStatus[]): Promise<number> {
  const { count, error } = await supabase
    .from(TABLES.tickets)
    .select('id', { count: 'exact', head: true })
    .in('status', statuses);
  if (error) throw error;
  return count ?? 0;
}

async function selectAiRuns(
  since: string,
): Promise<Array<{ latency_ms: number | null; confidence: number | string | null }>> {
  const { data, error } = await supabase
    .from(TABLES.aiRuns)
    .select('latency_ms, confidence')
    .gte('created_at', since)
    .limit(ROW_CAP);
  if (error) throw error;
  return (data ?? []) as Array<{
    latency_ms: number | null;
    confidence: number | string | null;
  }>;
}

// ---------------------------------------------------------------------------
// Aggregation helpers
// ---------------------------------------------------------------------------

/**
 * Every bucket in the range is emitted, including the empty ones — a chart
 * whose x-axis skips quiet periods lies about the shape of the traffic.
 */
function buildVolume(
  tickets: WindowTicket[],
  startMs: number,
  endMs: number,
  bucketMs: number,
): Metrics['volume'] {
  const buckets = new Map<number, { count: number; escalated: number }>();
  for (let t = startMs; t < endMs; t += bucketMs) {
    buckets.set(t, { count: 0, escalated: 0 });
  }

  for (const ticket of tickets) {
    const at = Date.parse(ticket.created_at);
    if (!Number.isFinite(at)) continue;
    const slot = buckets.get(Math.floor(at / bucketMs) * bucketMs);
    if (!slot) continue; // created before the snapped start — outside the chart
    slot.count++;
    if (ticket.escalation_reason) slot.escalated++;
  }

  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([at, v]) => ({ bucket: new Date(at).toISOString(), ...v }));
}

function tally(values: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return counts;
}

function topN(counts: Map<string, number>, n: number): Array<[string, number]> {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n === Infinity ? undefined : n);
}

function ms(from: string, to: string): number {
  return Math.max(0, Date.parse(to) - Date.parse(from));
}

function ratio(part: number, total: number): number {
  return total > 0 ? part / total : 0;
}

/** Millisecond averages are rounded to whole units; see mean() for ratios. */
function avg(values: number[]): number | null {
  return mean(values, 0);
}

function mean(values: number[], digits: number): number | null {
  if (!values.length) return null;
  const m = values.reduce((a, b) => a + b, 0) / values.length;
  const f = 10 ** digits;
  return Math.round(m * f) / f;
}

/** Nearest-rank percentile over an already-sorted ascending array. */
function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}
