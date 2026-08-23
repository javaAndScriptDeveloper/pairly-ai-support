import { supabase, TABLES } from '../db.js';
import { GITHUB_DEFAULTS, type GithubConfig } from '../github.js';

/**
 * One-time (but re-runnable) wiring of the GitHub bug-filing integration.
 *
 *   npm run github:setup -- --owner=pairly --repo=pairly-app
 *
 * The PAT itself is never passed on the command line — it lives in
 * `support_config.github_token`, so it is not left behind in the shell history.
 * This script only verifies it, makes sure the configured labels exist, and
 * writes owner/repo back into `support_config.github` with `enabled: true`.
 *
 * Safe to run repeatedly: every step is a check-then-act on state that may
 * already be correct.
 */

const API = 'https://api.github.com';
const UA = 'pairly-support-bot';

/** GitHub's own palette for `bug`, plus a neutral for anything custom. */
const LABEL_COLORS: Record<string, string> = {
  bug: 'd73a4a',
  'from-support': '0e8a16',
};
const DEFAULT_LABEL_COLOR = 'ededed';

interface GhResult {
  ok: boolean;
  status: number;
  body: any;
  headers: Headers;
}

async function gh(
  token: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<GhResult> {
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
  return { ok: res.ok, status: res.status, body, headers: res.headers };
}

function arg(name: string): string | null {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3).trim() : null;
}

function abort(message: string, ...details: string[]): never {
  console.error(`\n[github:setup] ✗ ${message}`);
  for (const d of details) console.error(`               ${d}`);
  process.exit(1);
}

async function main() {
  const owner = arg('owner');
  const repo = arg('repo');
  if (!owner || !repo) {
    abort(
      'missing --owner and/or --repo',
      'usage: npm run github:setup -- --owner=<user-or-org> --repo=<repo>',
    );
  }

  // 1) Config row + token ----------------------------------------------------
  const { data: rows, error } = await supabase
    .from(TABLES.config)
    .select('key, value')
    .in('key', ['github', 'github_token']);
  if (error) abort(`cannot read ${TABLES.config}: ${error.message}`);

  const byKey = Object.fromEntries((rows ?? []).map((r) => [r.key, r.value]));
  if (byKey['github'] === undefined) {
    abort(
      `${TABLES.config} has no row with key "github"`,
      'insert it with the default value {"enabled":false,"owner":null,"repo":null,"auto_file_bugs":true,"labels":["bug","from-support"]}',
    );
  }

  const token = typeof byKey['github_token'] === 'string' ? byKey['github_token'].trim() : '';
  if (!token) {
    abort(
      'support_config.github_token is empty',
      'paste a GitHub PAT with the `repo` scope into that row, then run this again:',
      `  update ${TABLES.config} set value = '"ghp_…"'::jsonb where key = 'github_token';`,
    );
  }

  const current = { ...GITHUB_DEFAULTS, ...((byKey['github'] ?? {}) as Partial<GithubConfig>) };
  const labels = Array.isArray(current.labels) ? current.labels : GITHUB_DEFAULTS.labels;

  // 2) The token itself ------------------------------------------------------
  const user = await gh(token, '/user');
  if (user.status === 401) {
    abort(
      'the token in support_config.github_token is invalid or expired (HTTP 401)',
      'generate a new PAT at https://github.com/settings/tokens and update the row',
    );
  }
  if (!user.ok) abort(`GET /user failed with HTTP ${user.status}: ${user.body?.message ?? ''}`);
  console.log(`[github:setup] ✓ token belongs to @${user.body?.login}`);

  // Classic PATs advertise their scopes in this header; fine-grained tokens send
  // it empty, so a missing `repo` scope is a warning here and a hard failure at
  // the repo check below, where the real permission shows up.
  const scopes = (user.headers.get('x-oauth-scopes') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (scopes.length && !scopes.includes('repo') && !scopes.includes('public_repo')) {
    abort(
      'the token is missing the `repo` scope',
      `it currently has: ${scopes.join(', ') || '(none)'}`,
      'edit the PAT at https://github.com/settings/tokens and tick `repo`',
    );
  }

  // 3) The repo --------------------------------------------------------------
  const repoRes = await gh(token, `/repos/${owner}/${repo}`);
  if (repoRes.status === 404) {
    abort(
      `repository ${owner}/${repo} does not exist, or this token cannot see it`,
      'check the spelling; a private repo needs a token with the `repo` scope',
    );
  }
  if (!repoRes.ok) {
    abort(`GET /repos/${owner}/${repo} failed with HTTP ${repoRes.status}: ${repoRes.body?.message ?? ''}`);
  }
  if (repoRes.body?.has_issues === false) {
    abort(
      `issues are disabled on ${owner}/${repo}`,
      'enable them in Settings → General → Features → Issues',
    );
  }
  const canPush = repoRes.body?.permissions?.push === true;
  console.log(
    `[github:setup] ✓ ${repoRes.body?.full_name} reachable (${repoRes.body?.private ? 'private' : 'public'}, write access: ${canPush ? 'yes' : 'no'})`,
  );
  if (!canPush) {
    abort(
      `the token can read ${owner}/${repo} but not write to it`,
      'filing an issue needs write access — use a token with the `repo` scope on this repository',
    );
  }

  // 4) Labels ----------------------------------------------------------------
  const existing = await gh(token, `/repos/${owner}/${repo}/labels?per_page=100`);
  const have = new Set<string>(
    Array.isArray(existing.body)
      ? existing.body.map((l: any) => String(l.name).toLowerCase())
      : [],
  );

  for (const label of labels) {
    if (have.has(label.toLowerCase())) {
      console.log(`[github:setup] ✓ label "${label}" already exists`);
      continue;
    }
    const created = await gh(token, `/repos/${owner}/${repo}/labels`, {
      method: 'POST',
      body: {
        name: label,
        color: LABEL_COLORS[label] ?? DEFAULT_LABEL_COLOR,
        description: 'Opened from a Pairly support ticket',
      },
    });
    if (created.ok) {
      console.log(`[github:setup] ✓ label "${label}" created`);
    } else if (created.status === 422) {
      // Someone created it between the list and the POST — that is the goal state.
      console.log(`[github:setup] ✓ label "${label}" already exists`);
    } else {
      // Not fatal: filing retries without labels rather than losing the issue.
      console.warn(
        `[github:setup] ! could not create label "${label}" (HTTP ${created.status}) — issues will be filed without labels if it stays missing`,
      );
    }
  }

  // 5) Flip the switch -------------------------------------------------------
  const next: GithubConfig = { ...current, owner, repo, enabled: true };
  const { error: upErr } = await supabase
    .from(TABLES.config)
    .update({ value: next, updated_by: 'github:setup' })
    .eq('key', 'github');
  if (upErr) abort(`cannot update ${TABLES.config}.github: ${upErr.message}`);

  console.log(
    `\n[github:setup] done — bugs from support will be filed to ${owner}/${repo}` +
      `\n[github:setup] auto_file_bugs=${next.auto_file_bugs}, labels=[${labels.join(', ')}]` +
      '\n[github:setup] the running server picks this up within ~5s; no restart needed',
  );
}

main().catch((err) => {
  console.error('[github:setup]', err instanceof Error ? err.message : err);
  process.exit(1);
});
