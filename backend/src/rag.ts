import { getConfig } from './config.js';
import { getArticles, matchKbChunks } from './db.js';
import { embed } from './gemini.js';
import type { ArticleContext, Classification, Customer } from './types.js';

/**
 * RAG retrieval over the live knowledge base.
 *
 *   1. Hybrid search — `match_kb_chunks` fuses pgvector cosine similarity with
 *      Postgres full-text search via RRF, optionally pre-filtered by intent.
 *   2. Article expansion — the matched chunks are expanded to their full
 *      `kb_articles.content`.
 *
 * Step 2 matters: chunks are ~900 characters and cut the "Коли ескалювати"
 * section of an article into a short tail chunk that rarely wins retrieval
 * (KB-PROFILE-001 chunk 1, KB-LOGIN-001 chunk 1). Feeding the generator only
 * the winning chunks would therefore drop the very rules that decide cases
 * like "status of my deletion request" or "photo still fails after a retry".
 * Articles are at most ~5 KB, so expanding the top few is cheap — and only
 * retrieved articles are ever injected, never the whole knowledge base.
 *
 * Routing rule from the case brief: cancellation instructions follow
 * `billing_platform` (the purchase channel), never `current_device`.
 */

const PLATFORM_ARTICLE: Record<string, string> = {
  Apple: 'KB-SUB-001',
  'Google Play': 'KB-SUB-002',
  Web: 'KB-SUB-003',
};
const CANCEL_ARTICLES = new Set(Object.values(PLATFORM_ARTICLE));

export async function retrieveArticles(
  userMessage: string,
  cls: Classification,
  account: Customer | null,
): Promise<ArticleContext[]> {
  const { retrieval } = await getConfig();
  const billing = account?.billing_platform ?? null;

  // Enrich the query with intent and purchase channel so the correct
  // per-platform cancellation article ranks first.
  const queryText = [
    userMessage,
    `intents: ${cls.intents.join(', ')}`,
    billing && billing !== 'None' ? `billing_platform: ${billing}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const embedding = await embed(queryText);
  const filter = cls.intents.filter((i) => i !== 'other');

  const base = {
    queryText,
    embedding,
    matchCount: retrieval.match_count,
    rrfK: retrieval.rrf_k,
    vectorWeight: retrieval.vector_weight,
    keywordWeight: retrieval.keyword_weight,
  };

  let chunks = await matchKbChunks({
    ...base,
    filterIntents: filter.length ? filter : null,
  });

  // The intent filter is a precision aid, not a gate — fall back to open search.
  if (!chunks.length) {
    chunks = await matchKbChunks({ ...base, filterIntents: null });
  }
  if (!chunks.length) return [];

  // Collapse chunks to articles, keeping the best score per article.
  const byArticle = new Map<string, { score: number; chunks: number[] }>();
  for (const c of chunks) {
    const prev = byArticle.get(c.article_id);
    if (prev) {
      prev.score = Math.max(prev.score, c.score);
      prev.chunks.push(c.chunk_index);
    } else {
      byArticle.set(c.article_id, { score: c.score, chunks: [c.chunk_index] });
    }
  }

  // Boost the cancellation article of the actual purchase channel, demote the
  // other two. Without this, a user on an iPhone who bought on the web gets
  // Apple steps — the single most important routing bug in the brief.
  const wanted = billing ? PLATFORM_ARTICLE[billing] : undefined;
  if (wanted) {
    for (const [articleId, entry] of byArticle) {
      if (!CANCEL_ARTICLES.has(articleId)) continue;
      entry.score += articleId === wanted ? 0.15 : -0.25;
    }
  }

  const ranked = [...byArticle.entries()]
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, retrieval.expand_articles);

  const articles = await getArticles(ranked.map(([id]) => id));
  const byId = new Map(articles.map((a: any) => [a.article_id as string, a]));

  return ranked
    .map(([articleId, entry]): ArticleContext | null => {
      const a = byId.get(articleId);
      if (!a) return null;
      return {
        article_id: articleId,
        title: a.title,
        category: a.category ?? null,
        content: a.content,
        escalation: a.escalation ?? null,
        score: entry.score,
        matched_chunks: [...new Set(entry.chunks)].sort((x, y) => x - y),
      };
    })
    .filter((a): a is ArticleContext => a !== null);
}
