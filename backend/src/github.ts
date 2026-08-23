import { logEvent, supabase, TABLES } from './db.js';
import type { Classification, Customer, Ticket } from './types.js';

/**
 * Files product defects discovered in support tickets as GitHub issues.
 *
 * Two entry points:
 *  - `maybeFileBugIssue()` — the automatic path, called by the worker on every
 *    processed ticket. It must be silent and total: no throw, no log spam, and
 *    a hard bias towards doing nothing.
 *  - `fileBugIssue()` — the manual path behind the "Створити issue" button in
 *    the agent desk. A human already decided, so it reports failures loudly.
 *
 * Configuration lives in `support_config` (rows `github` and `github_token`)
 * rather than in .env, so the repo can be pointed elsewhere and the PAT rotated
 * without a redeploy — the same contract as the Gemini key.
 */

const API = 'https://api.github.com';
const UA = 'pairly-support-bot';

export interface GithubConfig {
  enabled: boolean;
  owner: string | null;
  repo: string | null;
  auto_file_bugs: boolean;
  labels: string[];
}

export const GITHUB_DEFAULTS: GithubConfig = {
  enabled: false,
  owner: null,
  repo: null,
  auto_file_bugs: true,
  labels: ['bug', 'from-support'],
};

// ---------------------------------------------------------------------------
// Config — read straight from support_config
// ---------------------------------------------------------------------------
// config.ts does not expose the GitHub rows (it is owned elsewhere and models
// only the AI pipeline), so this module reads them itself with the same 5s TTL
// so an UPDATE in Supabase takes effect within seconds, without a redeploy.

const CACHE_TTL_MS = 5_000;
let cache: { value: { token: string; github: GithubConfig }; loadedAt: number } | null = null;

export async function getGithubConfig(): Promise<{ token: string; github: GithubConfig }> {
  const now = Date.now();
  if (cache && now - cache.loadedAt < CACHE_TTL_MS) return cache.value;

  const { data, error } = await supabase
    .from(TABLES.config)
    .select('key, value')
    .in('key', ['github', 'github_token']);

  if (error) {
    // Serving stale beats breaking the worker cycle over a config read.
    if (cache) return cache.value;
    return { token: '', github: { ...GITHUB_DEFAULTS } };
  }

  const byKey = Object.fromEntries((data ?? []).map((r) => [r.key, r.value]));
  const raw = (byKey['github'] ?? {}) as Partial<GithubConfig>;

  const value = {
    // Stored as a bare JSON string in its own row, like gemini_api_key.
    token: typeof byKey['github_token'] === 'string' ? byKey['github_token'].trim() : '',
    github: {
      ...GITHUB_DEFAULTS,
      ...raw,
      labels: Array.isArray(raw.labels) ? raw.labels : GITHUB_DEFAULTS.labels,
    },
  };

  cache = { value, loadedAt: now };
  return value;
}

/** Forces the next read to hit the database (used by the setup script). */
export function invalidateGithubCache(): void {
  cache = null;
}

function isConfigured(token: string, gh: GithubConfig): boolean {
  return Boolean(gh.enabled && token && gh.owner && gh.repo);
}

// ---------------------------------------------------------------------------
// Bug detection heuristic
// ---------------------------------------------------------------------------

/**
 * Intents that CAN describe something broken in the product. Everything else
 * is a policy, billing or how-to question and can never open an issue.
 * `paid_feature_not_working` / `entitlement_mismatch` are not in the Intent
 * union yet but are already produced by tuned prompts, so they are matched by
 * string rather than by type.
 */
const DEFECT_INTENTS: ReadonlySet<string> = new Set([
  'photo_upload_failed',
  'paid_feature_not_working',
  'entitlement_mismatch',
  'login_help',
]);

/**
 * Intents that veto the whole ticket even when a defect intent is also present.
 * "Скасував підписку, а гроші зняли" reads as broken, but it is a billing
 * dispute for a human, not an engineering defect — filing it would train the
 * backlog to be ignored.
 */
const NEVER_BUG_INTENTS: ReadonlySet<string> = new Set([
  'cancel_subscription',
  'check_subscription_status',
  'subscription_end_date',
  'access_after_cancel',
  'plan_features',
  'refund_request',
  'charge_dispute',
  'delete_account',
  'delete_data',
  'deletion_status',
  'report_user',
  'unmatch_user',
]);

/**
 * Words a person uses when something is actually broken, as opposed to when
 * they do not know how to do something. Ukrainian stems are deliberately
 * truncated ("помилк", "не завантаж") to cover the case endings.
 */
const DEFECT_LANGUAGE = new RegExp(
  [
    // Ukrainian
    'не\\s+працю', 'не\\s+пацю', 'перестал[оаи]?\\s+працю',
    'зламал', 'поламал', 'помилк', 'збій', 'збои',
    'не\\s+завантаж', 'не\\s+вантаж', 'не\\s+грузит',
    'вилітає', 'вилітають', 'вилетіл', 'закрива[єе]ться\\s+сам',
    'зависа', 'не\\s+відкрива', 'не\\s+відобража', 'не\\s+зберіга',
    'не\\s+додається', 'не\\s+надсила', 'не\\s+приходить\\s+код',
    '\\bбаг\\b', '\\bглюк',
    // English
    'crash', 'broken', 'not\\s+working', "does\\s?n[o']?t\\s+work",
    "won'?t\\s+(?:load|open|upload|start)", 'not\\s+load', 'fail(?:s|ed|ing|ure)?\\b',
    '\\berror\\b', '\\bbug\\b', 'freez', 'stuck', 'glitch', 'unable\\s+to\\s+(?:load|upload|log\\s?in)',
  ].join('|'),
  'i',
);

/**
 * A message this short ("не працює") names no screen, no step and no device —
 * an engineer could not act on it, and support should ask first.
 */
const MIN_MESSAGE_CHARS = 15;

/**
 * The AI's own confidence that it can resolve the ticket unaided. A real defect
 * legitimately scores LOW here (the AI cannot fix a broken uploader), so this
 * is not a "must be confident" gate — it only drops the floor cases where the
 * model understood nothing at all and its intents are noise.
 */
const MIN_CLASSIFICATION_CONFIDENCE = 0.3;

/**
 * Conservative on purpose: a false issue costs an engineer a triage cycle and
 * poisons the signal, while a missed one still reaches the same engineer
 * through the escalated ticket. All four conditions must hold.
 */
export function looksLikeProductBug(
  classification: Classification,
  lastUserMessage: string,
): boolean {
  const intents: string[] = classification.intents ?? [];
  if (!intents.some((i) => DEFECT_INTENTS.has(i))) return false;
  if (intents.some((i) => NEVER_BUG_INTENTS.has(i))) return false;

  const text = (lastUserMessage ?? '').trim();
  if (text.length < MIN_MESSAGE_CHARS) return false;
  if (!DEFECT_LANGUAGE.test(text)) return false;

  const confidence = classification.confidence;
  if (typeof confidence === 'number' && confidence < MIN_CLASSIFICATION_CONFIDENCE) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// GitHub REST
// ---------------------------------------------------------------------------

interface GhResponse {
  ok: boolean;
  status: number;
  body: any;
}

async function gh(
  token: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<GhResponse> {
  const res = await fetch(`${API}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': UA,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });

  const text = await res.text().catch(() => '');
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { ok: res.ok, status: res.status, body };
}

/** One line, never a stack trace — a GitHub outage must not drown the log. */
function explain(status: number, body: any): string {
  const msg = typeof body?.message === 'string' ? body.message : '';
  switch (status) {
    case 401:
      return 'HTTP 401 — support_config.github_token is invalid or expired';
    case 403:
      return `HTTP 403 — token lacks permission or is rate-limited${msg ? `: ${msg}` : ''}`;
    case 404:
      return 'HTTP 404 — repo not found, or the token cannot see it (private repo needs `repo` scope)';
    default:
      return `HTTP ${status}${msg ? `: ${msg}` : ''}`;
  }
}

// ---------------------------------------------------------------------------
// Issue content
// ---------------------------------------------------------------------------

/** GitHub issue titles over ~120 chars get truncated in every list view. */
function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

export function issueTitle(ticket: Ticket, subject: string): string {
  return `[${ticket.reference}] ${truncate(subject || 'Product defect', 110)}`;
}

function quote(text: string): string {
  const clean = (text ?? '').trim() || '—';
  return clean.split('\n').map((line) => `> ${line}`).join('\n');
}

/**
 * The issue body is a public engineering artefact, so it carries only the
 * pseudonymous `external_id` and account shape. No email, no ticket UUID, no
 * Supabase identifiers — a support agent looks the ticket up by its reference.
 */
export function issueBody(input: {
  ticket: Ticket;
  customer: Customer | null;
  lastUserMessage: string;
  classification?: Classification | null;
  source: 'ai' | 'agent';
  actorName?: string | null;
}): string {
  const { ticket, customer, classification } = input;
  const intents = classification?.intents?.length
    ? classification.intents.join(', ')
    : ticket.intents?.join(', ') || '—';
  const sentiment = classification?.sentiment ?? ticket.sentiment ?? '—';
  const confidence =
    typeof classification?.confidence === 'number'
      ? classification.confidence.toFixed(2)
      : typeof ticket.ai_confidence === 'number'
        ? ticket.ai_confidence.toFixed(2)
        : '—';

  const reporter =
    input.source === 'agent'
      ? `support agent${input.actorName ? ` (${input.actorName})` : ''}`
      : 'the Pairly support AI';

  return [
    '### Reported from a support ticket',
    '',
    `| Field | Value |`,
    `| --- | --- |`,
    `| Ticket | \`${ticket.reference}\` |`,
    `| Customer | \`${customer?.external_id ?? '—'}\` |`,
    `| Plan | ${customer?.plan ?? '—'} |`,
    `| Billing platform | ${customer?.billing_platform ?? '—'} |`,
    `| Subscription | ${customer?.subscription_status ?? '—'} |`,
    `| Device | ${customer?.current_device ?? '—'} |`,
    `| Detected intents | ${intents} |`,
    `| Sentiment | ${sentiment} |`,
    `| AI confidence | ${confidence} |`,
    '',
    '### What the user said',
    '',
    quote(input.lastUserMessage),
    '',
    '### Context',
    '',
    `Filed by ${reporter} from a live support conversation. The customer is`,
    'identified by their pseudonymous account id only — no email or internal',
    'record id is included here. Open the ticket by its reference in the agent',
    'desk for the full conversation, the account snapshot and the AI trace.',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

export interface FiledIssue {
  url: string;
  number: number;
  already_existed: boolean;
}

const BUG_FILED_EVENT = 'bug_filed';

/**
 * In-process guard. The `bug_filed` event is written only AFTER GitHub replies,
 * so two overlapping calls for the same ticket (worker retry racing the agent
 * button) would both see "no event" and both file. This closes that window in
 * the single process that does the filing.
 */
const filing = new Set<string>();

async function findExistingIssue(ticketId: string): Promise<FiledIssue | null> {
  const { data, error } = await supabase
    .from(TABLES.events)
    .select('payload')
    .eq('ticket_id', ticketId)
    .eq('type', BUG_FILED_EVENT)
    .order('created_at', { ascending: true })
    .limit(1);

  if (error) {
    // Fail CLOSED: if we cannot prove no issue exists, do not create a second.
    console.warn(`[github] dedup check failed (${error.message}) — skipping to stay safe`);
    return { url: '', number: 0, already_existed: true };
  }

  const payload = (data?.[0]?.payload ?? null) as { url?: string; number?: number } | null;
  if (!payload?.url) return null;
  return { url: payload.url, number: Number(payload.number ?? 0), already_existed: true };
}

// ---------------------------------------------------------------------------
// Creating the issue
// ---------------------------------------------------------------------------

async function createIssue(
  token: string,
  gh_: GithubConfig,
  issue: { title: string; body: string; labels: string[] },
): Promise<{ url: string; number: number } | { error: string }> {
  const path = `/repos/${gh_.owner}/${gh_.repo}/issues`;

  let res = await gh(token, path, {
    method: 'POST',
    body: { title: issue.title, body: issue.body, labels: issue.labels },
  });

  // A label the repo does not have (and that the token may not create) is
  // rejected as 422. The issue itself is what matters, so retry bare rather
  // than lose the report.
  if (!res.ok && res.status === 422 && issue.labels.length) {
    console.warn('[github] issue rejected with labels — retrying without them');
    res = await gh(token, path, {
      method: 'POST',
      body: { title: issue.title, body: issue.body },
    });
  }

  if (!res.ok) return { error: explain(res.status, res.body) };

  const url = res.body?.html_url as string | undefined;
  const number = res.body?.number as number | undefined;
  if (!url || typeof number !== 'number') {
    return { error: 'GitHub returned no issue url' };
  }
  return { url, number };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Automatic path. Called by the worker for every processed ticket, so it is
 * built to return null: an unconfigured integration, a non-defect ticket or a
 * GitHub outage all end here quietly. It never throws.
 */
export async function maybeFileBugIssue(input: {
  ticket: Ticket;
  customer: Customer | null;
  classification: Classification;
  lastUserMessage: string;
}): Promise<{ url: string; number: number } | null> {
  try {
    const { token, github } = await getGithubConfig();
    if (!isConfigured(token, github) || !github.auto_file_bugs) return null;
    if (!looksLikeProductBug(input.classification, input.lastUserMessage)) return null;

    const filed = await file({
      ticket: input.ticket,
      customer: input.customer,
      classification: input.classification,
      lastUserMessage: input.lastUserMessage,
      title: issueTitle(
        input.ticket,
        input.classification.user_request_summary || input.ticket.subject,
      ),
      source: 'ai',
      token,
      github,
    });

    if (!filed || filed.already_existed) return null;
    console.log(`[github] filed ${filed.url} for ${input.ticket.reference}`);
    return { url: filed.url, number: filed.number };
  } catch (err) {
    console.warn(
      `[github] auto-file skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * Manual path — an agent pressed the button. Unlike the automatic path this
 * throws on a misconfiguration, because someone is waiting for an answer and a
 * silent no-op would look like a broken button.
 */
export async function fileBugIssue(input: {
  ticket: Ticket;
  customer: Customer | null;
  /** Optional so the route can fall back to the ticket subject. */
  title?: string;
  body?: string;
  labels?: string[];
  actor?: { id: string; name: string };
  lastUserMessage?: string;
  classification?: Classification | null;
}): Promise<FiledIssue> {
  const { token, github } = await getGithubConfig();
  if (!isConfigured(token, github)) {
    throw new Error(
      'GitHub не налаштовано — заповніть support_config.github_token і запустіть npm run github:setup',
    );
  }

  const filed = await file({
    ticket: input.ticket,
    customer: input.customer,
    classification: input.classification ?? null,
    lastUserMessage: input.lastUserMessage ?? '',
    title: input.title?.trim()
      ? issueTitle(input.ticket, input.title)
      : issueTitle(input.ticket, input.ticket.subject),
    body: input.body,
    labels: input.labels,
    actor: input.actor,
    source: 'agent',
    token,
    github,
  });

  if (!filed) throw new Error('Не вдалося створити GitHub issue — дивіться лог сервера');
  // The dedup check can report "an issue exists" without knowing which one (see
  // findExistingIssue). Silent for the worker, but an agent must be told.
  if (filed.already_existed && !filed.url) {
    throw new Error('Не вдалося перевірити наявні issue для тікета — спробуйте ще раз');
  }
  return filed;
}

/** Shared body of both paths: dedup -> create -> record the event. */
async function file(input: {
  ticket: Ticket;
  customer: Customer | null;
  classification: Classification | null;
  lastUserMessage: string;
  title: string;
  body?: string;
  labels?: string[];
  actor?: { id: string; name: string };
  source: 'ai' | 'agent';
  token: string;
  github: GithubConfig;
}): Promise<FiledIssue | null> {
  const ticketId = input.ticket.id;

  const existing = await findExistingIssue(ticketId);
  if (existing) return existing;
  if (filing.has(ticketId)) {
    // Another call is mid-flight for this ticket; whoever wins writes the event.
    return null;
  }
  filing.add(ticketId);

  try {
    // Re-check after taking the slot: the racing call may have finished between
    // our SELECT and our add().
    const late = await findExistingIssue(ticketId);
    if (late) return late;

    const body =
      input.body?.trim() ||
      issueBody({
        ticket: input.ticket,
        customer: input.customer,
        lastUserMessage: input.lastUserMessage,
        classification: input.classification,
        source: input.source,
        actorName: input.actor?.name ?? null,
      });

    const result = await createIssue(input.token, input.github, {
      title: input.title,
      body,
      labels: input.labels ?? input.github.labels ?? [],
    });

    if ('error' in result) {
      console.warn(`[github] ${input.ticket.reference}: ${result.error}`);
      if (input.source === 'agent') throw new Error(`GitHub: ${result.error}`);
      return null;
    }

    // Written immediately, before anything else can fail — the event IS the
    // dedup key, and losing it would let the next worker tick file a duplicate.
    await logEvent(ticketId, BUG_FILED_EVENT, {
      actorType: input.source,
      actorId: input.actor?.id ?? null,
      actorName: input.actor?.name ?? null,
      note: input.title,
      payload: {
        url: result.url,
        number: result.number,
        repo: `${input.github.owner}/${input.github.repo}`,
        source: input.source,
      },
    });

    return { ...result, already_existed: false };
  } finally {
    filing.delete(ticketId);
  }
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export async function getGithubStatus(): Promise<{
  configured: boolean;
  owner: string | null;
  repo: string | null;
  auto_file_bugs: boolean;
  repo_reachable: boolean | null;
}> {
  const { token, github } = await getGithubConfig();
  const configured = isConfigured(token, github);

  let repo_reachable: boolean | null = null;
  if (configured) {
    const res = await gh(token, `/repos/${github.owner}/${github.repo}`);
    if (!res.ok) console.warn(`[github] ${github.owner}/${github.repo}: ${explain(res.status, res.body)}`);
    repo_reachable = res.ok;
  }

  return {
    configured,
    owner: github.owner,
    repo: github.repo,
    auto_file_bugs: github.auto_file_bugs,
    repo_reachable,
  };
}
