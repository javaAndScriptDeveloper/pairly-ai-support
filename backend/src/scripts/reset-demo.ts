import { supabase, TABLES } from '../db.js';

/**
 * Clears everything the AI and the agents produced, so an eval run starts from
 * a clean queue. Never touches customers, the knowledge base or the config —
 * those are seeded data that belongs to the project, not to a test run.
 */
async function main() {
  for (const table of [TABLES.aiRuns, TABLES.events, TABLES.messages, TABLES.tickets]) {
    const { error, count } = await supabase
      .from(table)
      .delete({ count: 'exact' })
      .not('id', 'is', null);
    if (error) throw error;
    console.log(`[reset] ${table}: ${count ?? 0} row(s) deleted`);
  }
}

main().catch((err) => {
  console.error('[reset]', err);
  process.exit(1);
});
