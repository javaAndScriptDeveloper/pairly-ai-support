import { supabase, TABLES } from './db.js';

/**
 * Runtime configuration lives in the `support_config` table as JSONB rows, so
 * ops can change the Gemini key, models, thresholds, escalation routing or the
 * brand palette without a redeploy. Values are cached for a few seconds, so an
 * UPDATE in Supabase takes effect almost immediately.
 *
 * NOTE: `gemini_api_key` is its own row holding a bare JSON string, not a
 * nested object. It already contains a real key in this project — never
 * overwrite it from code.
 */

export interface GeminiConfig {
  chat_model: string;
  embedding_model: string;
  embedding_dim: number;
  temperature: number;
  max_output_tokens: number;
  /** Gemini 3.x reasoning depth. Thinking tokens count against the output cap. */
  thinking_level: 'low' | 'medium' | 'high';
}

export interface AiConfig {
  enabled: boolean;
  greeting: string;
  confidence_threshold: number;
  max_clarify_turns: number;
}

export interface RetrievalConfig {
  match_count: number;
  vector_weight: number;
  keyword_weight: number;
  rrf_k: number;
  /** How many distinct articles get expanded to full text for the generator. */
  expand_articles: number;
}

export interface EscalationConfig {
  default_tier: number;
  intent_tier_map: Record<string, number>;
  always_escalate_intents: string[];
  sentiment_escalate: string[];
  human_request_patterns: string[];
}

export interface PromptsConfig {
  system: string;
  handoff_summary: string;
}

/** One alerting rule. Thresholds are optional because not every rule has one. */
export interface TelegramAlertsConfig {
  angry_sentiment: { enabled: boolean };
  escalation_burst: { enabled: boolean; threshold: number; window_minutes: number };
  backlog: { enabled: boolean; threshold: number };
  ai_error: { enabled: boolean; threshold: number; window_minutes: number };
}

export interface TelegramConfig {
  enabled: boolean;
  /** Numeric for private chats, "@channel" or "-100…" for groups. */
  chat_id: string | number | null;
  /** Per-rule silence window, so a burst produces one message, not fifty. */
  cooldown_minutes: number;
  alerts: TelegramAlertsConfig;
}

export interface WorkerConfig {
  poll_interval_ms: number;
  batch_size: number;
  /** Tickets stuck in ai_handling longer than this are returned to pending. */
  stuck_after_ms: number;
}

export interface AppConfig {
  apiKey: string;
  telegramToken: string;
  gemini: GeminiConfig;
  telegram: TelegramConfig;
  ai: AiConfig;
  retrieval: RetrievalConfig;
  escalation: EscalationConfig;
  prompts: PromptsConfig;
  worker: WorkerConfig;
  theme: Record<string, string | number>;
}

const DEFAULTS = {
  gemini: {
    chat_model: 'gemini-2.5-flash',
    embedding_model: 'text-embedding-004',
    embedding_dim: 768,
    temperature: 0.3,
    max_output_tokens: 3072,
    thinking_level: 'low' as const,
  },
  ai: {
    enabled: true,
    greeting: '',
    confidence_threshold: 0.65,
    max_clarify_turns: 2,
  },
  retrieval: {
    match_count: 6,
    vector_weight: 1,
    keyword_weight: 1,
    rrf_k: 60,
    expand_articles: 3,
  },
  escalation: {
    default_tier: 1,
    intent_tier_map: {} as Record<string, number>,
    always_escalate_intents: [] as string[],
    sentiment_escalate: ['angry', 'frustrated'],
    human_request_patterns: [] as string[],
  },
  prompts: { system: '', handoff_summary: '' },
  theme: {} as Record<string, string | number>,
  telegram: {
    enabled: false,
    chat_id: null as string | number | null,
    cooldown_minutes: 10,
    alerts: {
      angry_sentiment: { enabled: true },
      escalation_burst: { enabled: true, threshold: 10, window_minutes: 60 },
      backlog: { enabled: true, threshold: 20 },
      ai_error: { enabled: true, threshold: 3, window_minutes: 15 },
    },
  } satisfies TelegramConfig,
};

/** Worker cadence is not a DB concern — it is how this process is deployed. */
const WORKER: WorkerConfig = {
  poll_interval_ms: Number(process.env.WORKER_TICK_MS ?? 1000),
  batch_size: Number(process.env.WORKER_BATCH ?? 5),
  stuck_after_ms: Number(process.env.WORKER_STUCK_MS ?? 60_000),
};

function mergeAlerts(raw: Partial<TelegramAlertsConfig> | undefined): TelegramAlertsConfig {
  const d = DEFAULTS.telegram.alerts;
  return {
    angry_sentiment: { ...d.angry_sentiment, ...(raw?.angry_sentiment ?? {}) },
    escalation_burst: { ...d.escalation_burst, ...(raw?.escalation_burst ?? {}) },
    backlog: { ...d.backlog, ...(raw?.backlog ?? {}) },
    ai_error: { ...d.ai_error, ...(raw?.ai_error ?? {}) },
  };
}

const CACHE_TTL_MS = 5_000;
let cache: { value: AppConfig; loadedAt: number } | null = null;

export async function getConfig(): Promise<AppConfig> {
  const now = Date.now();
  if (cache && now - cache.loadedAt < CACHE_TTL_MS) return cache.value;

  const { data, error } = await supabase
    .from(TABLES.config)
    .select('key, value');

  if (error) {
    if (cache) {
      console.error('[config] reload failed, serving stale:', error.message);
      return cache.value;
    }
    throw new Error(`[config] cannot read ${TABLES.config}: ${error.message}`);
  }

  const byKey = Object.fromEntries((data ?? []).map((r) => [r.key, r.value]));

  const tg = (byKey['telegram'] ?? {}) as Partial<TelegramConfig>;

  const value: AppConfig = {
    // Stored as a bare JSON string in its own row.
    apiKey: typeof byKey['gemini_api_key'] === 'string' ? byKey['gemini_api_key'] : '',
    telegramToken:
      typeof byKey['telegram_bot_token'] === 'string' ? byKey['telegram_bot_token'] : '',
    gemini: { ...DEFAULTS.gemini, ...(byKey['gemini'] ?? {}) },
    telegram: {
      ...DEFAULTS.telegram,
      ...tg,
      // Merged one level deeper than the other sections: an operator editing a
      // single rule in the JSON must not silently drop the other rules'
      // thresholds, which a shallow spread of `alerts` would do.
      alerts: mergeAlerts(tg.alerts),
    },
    ai: { ...DEFAULTS.ai, ...(byKey['ai'] ?? {}) },
    retrieval: { ...DEFAULTS.retrieval, ...(byKey['retrieval'] ?? {}) },
    escalation: { ...DEFAULTS.escalation, ...(byKey['escalation'] ?? {}) },
    prompts: { ...DEFAULTS.prompts, ...(byKey['prompts'] ?? {}) },
    worker: WORKER,
    theme: { ...DEFAULTS.theme, ...(byKey['theme'] ?? {}) },
  };

  if (!value.apiKey) {
    console.warn('[config] support_config.gemini_api_key is empty — Gemini calls will fail');
  }

  cache = { value, loadedAt: now };
  return value;
}

/** Forces the next getConfig() to hit the database (used by the admin API). */
export function invalidateConfigCache(): void {
  cache = null;
}
