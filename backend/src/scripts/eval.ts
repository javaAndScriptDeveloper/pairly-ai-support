import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { supabase, TABLES } from '../db.js';

/**
 * Replays the 66 rows of the Test_Queries sheet against the running system and
 * scores them against the sheet's ground truth.
 *
 * Requires the API + worker to be up (`npm run dev`), because the whole point
 * is to exercise the real path: HTTP intake -> pending -> the 1s worker ->
 * classification -> retrieval -> escalation -> resolution.
 *
 * Multi-turn conversations (C013, C038) send turn 2 only after turn 1 has
 * settled, which is what makes repeat detection observable.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const API = process.env.API_URL ?? 'http://localhost:8787';
const SETTLE_TIMEOUT_MS = 90_000;
const CONCURRENCY = Number(process.env.EVAL_CONCURRENCY ?? 3);

interface TestCase {
  test_id: string;
  conversation_id: string;
  turn_number: number;
  user_id: string;
  message: string;
  expected_intent: string;
  expected_action: 'ANSWER' | 'ASK_CLARIFY' | 'ESCALATE' | 'ANSWER_THEN_ESCALATE';
  should_escalate: boolean;
  escalation_reason: string | null;
  expected_article_ids: string[];
  expected_key_points: string;
  tone_check: string;
}

interface Result {
  test_id: string;
  user_id: string;
  message: string;
  expected_action: string;
  actual_action: string;
  action_ok: boolean;
  expected_escalate: boolean;
  actual_escalate: boolean;
  escalate_ok: boolean;
  expected_articles: string[];
  actual_articles: string[];
  articles_ok: boolean;
  tier: number | null;
  escalation_reason: string | null;
  confidence: number | null;
  reply: string;
  error?: string;
}

const DECISION_TO_ACTION: Record<string, string> = {
  answer: 'ANSWER',
  clarify: 'ASK_CLARIFY',
  answer_then_escalate: 'ANSWER_THEN_ESCALATE',
  escalate_only: 'ESCALATE',
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function postMessage(tc: TestCase, newConversation: boolean) {
  const res = await fetch(`${API}/api/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      user_id: tc.user_id,
      message: tc.message,
      new_conversation: newConversation,
    }),
  });
  if (!res.ok) throw new Error(`POST /api/requests → ${res.status} ${await res.text()}`);
  return (await res.json()) as { id: string; reference: string };
}

const SETTLED = ['resolved', 'escalated', 'awaiting_user', 'closed', 'in_progress'];

/**
 * Waits for the worker to finish this turn.
 *
 * Two subtleties, both learned the hard way:
 *  - the ticket UPDATE lands *after* the ai_runs insert, so reading the status
 *    as soon as a run appears reports a ticket still in ai_handling and scores
 *    a correct escalation as esc=false;
 *  - the failure path escalates without writing an ai_run at all, so waiting
 *    only on ai_runs hangs until the timeout.
 * So we wait for the ticket to settle, and return the run only if there is one.
 */
async function waitForTurn(ticketId: string, afterRuns: number) {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { data: ticket } = await supabase
      .from(TABLES.tickets)
      .select('status, tier, escalation_reason')
      .eq('id', ticketId)
      .single();

    if (ticket && SETTLED.includes(ticket.status)) {
      const { data: runs } = await supabase
        .from(TABLES.aiRuns)
        .select('*')
        .eq('ticket_id', ticketId)
        .order('created_at', { ascending: true });
      // The status is settled; give a lagging run insert a moment to appear.
      if ((runs?.length ?? 0) > afterRuns) {
        return { ticket, run: runs![runs!.length - 1] };
      }
      await sleep(400);
      const { data: retry } = await supabase
        .from(TABLES.aiRuns)
        .select('*')
        .eq('ticket_id', ticketId)
        .order('created_at', { ascending: true });
      return {
        ticket,
        run: (retry?.length ?? 0) > afterRuns ? retry![retry!.length - 1] : null,
      };
    }
    await sleep(500);
  }
  throw new Error(`timed out after ${SETTLE_TIMEOUT_MS}ms waiting for the worker`);
}

async function runConversation(turns: TestCase[]): Promise<Result[]> {
  const out: Result[] = [];
  let ticketId: string | null = null;
  let runsSoFar = 0;

  for (const tc of turns) {
    try {
      const ticket = await postMessage(tc, tc.turn_number === 1);
      ticketId = ticket.id;

      const { ticket: fresh, run } = await waitForTurn(ticketId, runsSoFar);
      if (run) runsSoFar++;

      const { data: msg } = run?.message_id
        ? await supabase
            .from(TABLES.messages)
            .select('content')
            .eq('id', run.message_id)
            .maybeSingle()
        : { data: null };

      // No run means the AI failed and the ticket was escalated as a safety net.
      const actualAction = run
        ? (DECISION_TO_ACTION[run.decision] ?? run.decision)
        : 'AI_ERROR';
      const actualArticles: string[] = (run?.retrieved ?? []).map((r: any) => r.article_id);
      const actualEscalate = fresh?.status === 'escalated';

      out.push({
        test_id: tc.test_id,
        user_id: tc.user_id,
        message: tc.message,
        expected_action: tc.expected_action,
        actual_action: actualAction,
        action_ok: actualAction === tc.expected_action,
        expected_escalate: tc.should_escalate,
        actual_escalate: actualEscalate,
        escalate_ok: actualEscalate === tc.should_escalate,
        expected_articles: tc.expected_article_ids,
        actual_articles: actualArticles,
        // The sheet lists the articles the answer must be grounded in; we
        // require every expected article to have been retrieved.
        articles_ok: tc.expected_article_ids.every((a) => actualArticles.includes(a)),
        tier: fresh?.tier ?? null,
        escalation_reason: fresh?.escalation_reason ?? null,
        confidence: run?.confidence ?? null,
        reply: msg?.content ?? '',
      });
    } catch (err) {
      out.push({
        test_id: tc.test_id,
        user_id: tc.user_id,
        message: tc.message,
        expected_action: tc.expected_action,
        actual_action: 'ERROR',
        action_ok: false,
        expected_escalate: tc.should_escalate,
        actual_escalate: false,
        escalate_ok: false,
        expected_articles: tc.expected_article_ids,
        actual_articles: [],
        articles_ok: false,
        tier: null,
        escalation_reason: null,
        confidence: null,
        reply: '',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}

async function main() {
  const only = process.argv.find((a) => a.startsWith('--only='))?.split('=')[1];

  const raw = await readFile(resolve(HERE, '../../fixtures/test-queries.json'), 'utf8');
  let cases = JSON.parse(raw) as TestCase[];
  if (only) {
    const wanted = new Set(only.split(','));
    cases = cases.filter((c) => wanted.has(c.test_id) || wanted.has(c.conversation_id));
  }

  // Group into conversations so multi-turn cases stay ordered.
  const conversations = new Map<string, TestCase[]>();
  for (const c of cases) {
    const list = conversations.get(c.conversation_id) ?? [];
    list.push(c);
    conversations.set(c.conversation_id, list);
  }
  for (const list of conversations.values()) {
    list.sort((a, b) => a.turn_number - b.turn_number);
  }

  const health = await fetch(`${API}/api/health`).catch(() => null);
  if (!health?.ok) {
    throw new Error(`API is not reachable at ${API} — start it with "npm run dev"`);
  }

  console.log(
    `[eval] ${cases.length} cases in ${conversations.size} conversations, concurrency ${CONCURRENCY}\n`,
  );

  const queue = [...conversations.values()];
  const results: Result[] = [];
  let done = 0;

  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length) {
        const turns = queue.shift()!;
        const res = await runConversation(turns);
        results.push(...res);
        done++;
        for (const r of res) {
          const mark = r.action_ok && r.escalate_ok ? '✓' : '✗';
          console.log(
            `${mark} ${r.test_id.padEnd(6)} ${r.expected_action.padEnd(21)} → ${r.actual_action.padEnd(21)} ` +
              `esc:${String(r.actual_escalate).padEnd(5)} kb:${r.articles_ok ? 'ok ' : 'MISS'} ` +
              `[${r.actual_articles.join(',') || '—'}]${r.error ? ' ' + r.error : ''}`,
          );
        }
        if (done % 10 === 0) console.log(`  … ${done}/${conversations.size} conversations`);
      }
    }),
  );

  results.sort((a, b) => a.test_id.localeCompare(b.test_id));

  const n = results.length;
  const pct = (k: number) => `${k}/${n} (${Math.round((k / n) * 100)}%)`;
  const actionOk = results.filter((r) => r.action_ok).length;
  const escOk = results.filter((r) => r.escalate_ok).length;
  const kbOk = results.filter((r) => r.articles_ok).length;
  const errors = results.filter((r) => r.error);

  console.log('\n──────────── SUMMARY ────────────');
  console.log(`expected_action   ${pct(actionOk)}`);
  console.log(`should_escalate   ${pct(escOk)}`);
  console.log(`KB grounding      ${pct(kbOk)}`);
  if (errors.length) console.log(`errors            ${errors.length}`);

  const failures = results.filter((r) => !r.action_ok || !r.escalate_ok);
  if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) {
      console.log(
        `  ${f.test_id}  expected ${f.expected_action}/esc=${f.expected_escalate}, ` +
          `got ${f.actual_action}/esc=${f.actual_escalate}` +
          `${f.escalation_reason ? ` — "${f.escalation_reason}"` : ''}${f.error ? ` — ${f.error}` : ''}`,
      );
    }
  }

  const reportsDir = resolve(HERE, '../../reports');
  await mkdir(reportsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = resolve(reportsDir, `eval-${stamp}.json`);
  await writeFile(
    path,
    JSON.stringify(
      { generated_at: new Date().toISOString(), totals: { n, actionOk, escOk, kbOk }, results },
      null,
      2,
    ),
  );
  console.log(`\n[eval] report → ${path}`);
}

main().catch((err) => {
  console.error('[eval]', err);
  process.exit(1);
});
