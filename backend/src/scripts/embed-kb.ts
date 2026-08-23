import { getConfig } from '../config.js';
import { supabase, TABLES } from '../db.js';
import { embed } from '../gemini.js';

/**
 * Backfills `kb_chunks.embedding`.
 *
 * The knowledge base itself is already loaded (18 articles, 48 chunks), but
 * every embedding is NULL — which silently reduces `match_kb_chunks` to
 * keyword-only search. Nothing else in the system works properly until this
 * has run once.
 *
 * Idempotent: only touches rows where embedding IS NULL, unless --force.
 */

const force = process.argv.includes('--force');

async function main() {
  const { gemini } = await getConfig();
  console.log(
    `[embed-kb] model=${gemini.embedding_model} dim=${gemini.embedding_dim}${force ? ' (force)' : ''}`,
  );

  let query = supabase
    .from(TABLES.kbChunks)
    .select('id, article_id, chunk_index, heading, content')
    .order('article_id')
    .order('chunk_index');
  if (!force) query = query.is('embedding', null);

  const { data: chunks, error } = await query;
  if (error) throw error;

  if (!chunks?.length) {
    console.log('[embed-kb] nothing to do — every chunk already has an embedding');
    return;
  }
  console.log(`[embed-kb] embedding ${chunks.length} chunk(s)`);

  let done = 0;
  let failed = 0;
  for (const chunk of chunks) {
    try {
      // Prefixing the heading gives the vector some article-level context,
      // which matters because chunks are split mid-list.
      const text = chunk.heading
        ? `${chunk.heading}\n\n${chunk.content}`
        : chunk.content;
      const vector = await embed(text);

      const { error: upErr } = await supabase
        .from(TABLES.kbChunks)
        .update({ embedding: vector })
        .eq('id', chunk.id);
      if (upErr) throw upErr;

      done++;
      process.stdout.write(
        `\r[embed-kb] ${done}/${chunks.length} (${chunk.article_id}#${chunk.chunk_index})   `,
      );
    } catch (err) {
      failed++;
      console.error(
        `\n[embed-kb] FAILED ${chunk.article_id}#${chunk.chunk_index}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  const { count } = await supabase
    .from(TABLES.kbChunks)
    .select('id', { count: 'exact', head: true })
    .not('embedding', 'is', null);

  console.log(`\n[embed-kb] done: ${done} embedded, ${failed} failed`);
  console.log(`[embed-kb] chunks with an embedding: ${count}`);
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[embed-kb]', err);
  process.exit(1);
});
