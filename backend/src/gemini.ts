import { getConfig } from './config.js';
import type { Classification, Intent, Message, Sentiment, Customer } from './types.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

async function post(path: string, body: unknown): Promise<any> {
  const { apiKey } = await getConfig();
  const res = await fetch(`${BASE}/${path}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Gemini ${path} → ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.json();
}

/**
 * Pulls the reply text out of a generateContent response.
 *
 * Gemini 3.x models bill their reasoning against maxOutputTokens, so hitting
 * the cap yields a truncated answer with finishReason MAX_TOKENS. Sending a
 * half-written cancellation step to a customer is worse than handing the
 * ticket to a human, so that case throws and the worker escalates.
 */
function extractText(json: any, where: string): string {
  const candidate = json.candidates?.[0];
  const text = (candidate?.content?.parts ?? [])
    .map((p: any) => p.text ?? '')
    .join('')
    .trim();

  if (candidate?.finishReason === 'MAX_TOKENS') {
    const thoughts = json.usageMetadata?.thoughtsTokenCount ?? 0;
    throw new Error(
      `Gemini ${where} hit maxOutputTokens (${thoughts} tokens went to reasoning) — ` +
        'raise support_config.gemini.max_output_tokens or lower thinking_level',
    );
  }
  if (!text) {
    throw new Error(`Gemini ${where} returned no text (finishReason=${candidate?.finishReason})`);
  }
  return text;
}

// ---------------------------------------------------------------------------
// Embeddings (RAG query + KB ingestion)
// ---------------------------------------------------------------------------
export async function embed(text: string): Promise<number[]> {
  const { gemini } = await getConfig();

  // kb_chunks.embedding is vector(768). text-embedding-004 returns 768 natively;
  // gemini-embedding-001 defaults to 3072 and must be told to truncate, or the
  // insert fails with a dimension mismatch.
  const body: Record<string, unknown> = { content: { parts: [{ text }] } };
  if (gemini.embedding_model !== 'text-embedding-004') {
    body.outputDimensionality = gemini.embedding_dim;
  }

  const json = await post(`models/${gemini.embedding_model}:embedContent`, body);
  const values = json.embedding?.values as number[] | undefined;
  if (!values?.length) throw new Error('Gemini returned an empty embedding');
  if (values.length !== gemini.embedding_dim) {
    throw new Error(
      `Embedding dimension ${values.length} does not match the vector(${gemini.embedding_dim}) column`,
    );
  }
  return values;
}

// ---------------------------------------------------------------------------
// Structured classification: intents, sentiment, repetition, confidence
// ---------------------------------------------------------------------------
const INTENTS: Intent[] = [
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
  'unmatch_user',
  'report_user',
  'manage_filters',
  'update_profile',
  'identity_change',
  'photo_upload_failed',
  'manage_notifications',
  'login_help',
  'provider_data_conflict',
  'other',
];

const SENTIMENTS: Sentiment[] = ['neutral', 'confused', 'frustrated', 'angry'];

export async function classify(
  userMessage: string,
  history: Message[],
  account: Customer | null,
): Promise<Classification> {
  const { gemini } = await getConfig();

  const historyText = history
    .map((m) => `[${m.role}] ${m.content}`)
    .join('\n')
    .slice(-6000);

  const prompt = `Ти — класифікатор запитів служби підтримки dating-застосунку Pairly.
Проаналізуй ОСТАННЄ повідомлення користувача в контексті історії розмови та даних акаунта.

ІСТОРІЯ РОЗМОВИ (може бути порожньою):
${historyText || '(порожньо)'}

ДАНІ АКАУНТА (JSON, джерело істини):
${JSON.stringify(account ?? {}, null, 0)}

ОСТАННЄ ПОВІДОМЛЕННЯ КОРИСТУВАЧА:
"""${userMessage}"""

Правила:
- intents: усі intents з дозволеного списку, які присутні в повідомленні.
- sentiment: "frustrated"/"angry" лише за явними ознаками (капслок + скарга, пряма агресія, втрата довіри, повторні негативні формулювання після наданих кроків). Одне різке слово в нейтральному запиті — ще не frustration.
- is_repeat_of_unresolved: true, якщо користувач вдруге ставить по суті те саме невирішене питання, навіть іншими словами, після того як бот уже відповів у цій розмові.
- data_conflict: ВУЗЬКИЙ тригер. true ЛИШЕ якщо (а) обов'язкових даних акаунта немає, або (б) користувач цитує статус ВІД СВОГО billing_platform, який прямо суперечить subscription_status акаунта (напр. billing_platform=Apple, Apple каже "скасовано", а в акаунті ACTIVE_RENEWS).
  НЕ вважай конфліктом і став false, якщо:
  • користувач дивиться не туди, де купував (billing_platform=Web, а він шукає в Apple; billing_platform=Apple, а він не бачить підписку в Google Play) — це пояснюється даними акаунта;
  • користувач думає, що скасував, а в акаунті ACTIVE_RENEWS — відміна просто не зафіксована, це теж пояснюється;
  • користувач описує PAYMENT_RETRY, і в акаунті справді PAYMENT_RETRY;
  • користувач помиляється щодо того, що робить видалення застосунку чи акаунта.
  У всіх цих випадках дані акаунта — джерело істини, і відповісти можна.
- Розрізняй delete_data (як видалити дані — self-service) і deletion_status (статус уже надісланого запиту на видалення).
- identity_change — зміна дати народження або іншого identity-поля, яке не редагується самостійно.
- photo_upload_failed — фото не завантажується І користувач уже пробував повторно (KB дозволяє лише один retry).
- provider_data_conflict — користувач цитує статус від Apple/Google/Web, який суперечить даним акаунта Pairly.
- confidence: 0..1 — впевненість, що на запит можна повністю відповісти з бази знань + даних акаунта без людини.
- user_request_summary: один короткий підсумок українською для живого агента.`;

  const json = await post(`models/${gemini.chat_model}:generateContent`, {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0,
      maxOutputTokens: gemini.max_output_tokens,
      thinkingConfig: { thinkingLevel: gemini.thinking_level },
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          intents: { type: 'ARRAY', items: { type: 'STRING', enum: INTENTS } },
          sentiment: { type: 'STRING', enum: SENTIMENTS },
          is_repeat_of_unresolved: { type: 'BOOLEAN' },
          data_conflict: { type: 'BOOLEAN' },
          confidence: { type: 'NUMBER' },
          user_request_summary: { type: 'STRING' },
        },
        required: [
          'intents',
          'sentiment',
          'is_repeat_of_unresolved',
          'data_conflict',
          'confidence',
          'user_request_summary',
        ],
      },
    },
  });

  const parsed = JSON.parse(extractText(json, 'classify')) as Classification;
  parsed.intents = parsed.intents?.length ? parsed.intents : ['other'];
  return parsed;
}

// ---------------------------------------------------------------------------
// Grounded reply generation (Tone of Voice enforced in the system prompt)
// ---------------------------------------------------------------------------
const TONE_OF_VOICE = `Ти — AI Support Agent застосунку для знайомств Pairly. Відповідай УКРАЇНСЬКОЮ.

Tone of Voice (обов'язково):
- Теплий, спокійний, поважний. Ніколи не повчай і не натякай, що користувач "мав би знати".
- Спочатку одне коротке речення acknowledge, потім рішення. Active voice.
- Ясність передусім: 2–6 коротких речень; кроки — короткими нумерованими списками; одна дія за раз.
- Будь точним зі статусом: використовуй ЛИШЕ реальні значення акаунта. Ніколи не кажи "скасовано", якщо auto_renew=true.
- Не дзеркаль агресію. Не перекладай провину на Apple/Google — поясни точний наступний крок.

Жорсткі правила:
- Для інструкцій з відміни використовуй billing_platform (канал покупки), а НЕ current_device.
- Дати доступу бери лише з subscription_period_end; нічого не розраховуй сам.
- Ніколи не обіцяй refund, його схвалення/відхилення або строки повернення коштів.
- Ніколи не проси пароль, verification code чи повний номер картки.
- Не вигадуй статуси, дати, функції чи відсутні дані.
- Під час handoff НЕ кажи: "Я більше нічим не можу допомогти", "Зверніться в Apple/Google самостійно", "Зачекайте 24/48 годин", "Поясніть проблему агенту ще раз".`;

export interface GenerateReplyInput {
  userMessage: string;
  history: Message[];
  account: Customer | null;
  /** Entitlements of the customer's plan, from the plan_features table. */
  planFeatures: Record<string, unknown> | null;
  articles: { article_id: string; title: string; content: string }[];
  mode: 'answer' | 'clarify' | 'answer_then_escalate' | 'escalate_only';
  escalationReason: string | null;
}

export async function generateReply(input: GenerateReplyInput): Promise<string> {
  const { gemini, prompts } = await getConfig();

  // The operator-editable prompt from support_config comes first; the hard
  // Tone of Voice invariants are appended so a config edit cannot remove them.
  const systemInstruction = [prompts.system, TONE_OF_VOICE]
    .filter(Boolean)
    .join('\n\n');

  const kbBlock = input.articles
    .map((a) => `### ${a.article_id} — ${a.title}\n${a.content}`)
    .join('\n\n')
    .slice(0, 24000);

  const historyText = input.history
    .map((m) => `[${m.role}] ${m.content}`)
    .join('\n')
    .slice(-4000);

  const modeInstruction =
    input.mode === 'answer'
      ? 'Повністю виріши запит. Заверши конкретним next step або підтвердженням результату.'
      : input.mode === 'clarify'
        ? 'До цього акаунта не прив’язана активна підписка. Скажи це прямо і без припущень, не вигадуй підписку, і постав РІВНО ОДНЕ конкретне уточнювальне питання: чи не оформлював користувач підписку через інший акаунт Pairly або інший канал покупки (Apple, Google Play, сайт).'
        : input.mode === 'answer_then_escalate'
        ? `Спочатку коректно закрий cancellation-частину (за billing_platform та subscription_status), а ПОТІМ одним теплим реченням поясни, що решту питання передаєш колезі з Support разом із контекстом, щоб користувачу не довелося повторюватися. Причина handoff: ${input.escalationReason}.`
          : `НЕ вирішуй запит по суті. Одним реченням визнач ситуацію (без суперечок і зайвих пояснень) та повідом, що передаєш діалог колезі з Support разом з усім контекстом, щоб користувачу не довелося повторюватися. Причина handoff: ${input.escalationReason}. Не обіцяй результат чи строки.`;

  const prompt = `ДАНІ АКАУНТА КОРИСТУВАЧА (джерело істини, пріоритет №1 — вищий за приклади з KB):
${JSON.stringify(input.account ?? {}, null, 0)}

ФУНКЦІЇ ПЛАНУ "${input.account?.plan ?? '—'}" (entitlements):
${JSON.stringify(input.planFeatures ?? {}, null, 0)}

СТАТТІ БАЗИ ЗНАНЬ (використовуй лише їх, не вигадуй):
${kbBlock || '(релевантних статей не знайдено — не вигадуй фактів)'}

ІСТОРІЯ РОЗМОВИ:
${historyText || '(порожньо)'}

ПОВІДОМЛЕННЯ КОРИСТУВАЧА:
"""${input.userMessage}"""

ЗАВДАННЯ: ${modeInstruction}`;

  const json = await post(`models/${gemini.chat_model}:generateContent`, {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: gemini.temperature,
      maxOutputTokens: gemini.max_output_tokens,
      thinkingConfig: { thinkingLevel: gemini.thinking_level },
    },
  });

  return extractText(json, 'generateReply');
}
