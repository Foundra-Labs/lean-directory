// POST /v1/beta/apply: a beta application becomes an issue in a private GitHub repo, so answers stay private
// and need no database. Needs env.BETA_REPO ("owner/name") and the secret env.GITHUB_BETA_TOKEN (issues:write on that repo only).
import { readJsonLimited } from './body-limit.mjs';

const GH = 'https://api.github.com';
const DAY_MS = 86_400_000;
export const MIN_ACCOUNT_DAYS = 30;
export const LEAN_LEVELS = ['none', 'some', 'shipped proofs'];
const HANDLE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const X_HANDLE = /^@?[A-Za-z0-9_]{1,15}$/;

const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
// Stops @mentions and markdown from pinging people or breaking the issue layout.
const quiet = (s) => s.replace(/@/g, '@​').replace(/[<>`]/g, '');

/** -> { ok: true, app } | { ok: false, error } */
export function validate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Send a JSON object.' };
  if (body.website) return { ok: false, error: 'Rejected.' }; // honeypot field the form hides
  const github = text(body.github, 39).replace(/^@/, '');
  if (!HANDLE.test(github)) return { ok: false, error: 'Give a valid GitHub username.' };
  const x = text(body.x, 16);
  if (x && !X_HANDLE.test(x)) return { ok: false, error: 'The X handle is not valid.' };
  if (body.commit !== true) return { ok: false, error: 'The beta needs 2 to 5 days of your agent and compute on bounties.' };
  const agent = text(body.agent, 200);
  const compute = text(body.compute, 200);
  if (!agent || !compute) return { ok: false, error: 'Say which agent and what compute you will use.' };
  if (!LEAN_LEVELS.includes(body.lean)) return { ok: false, error: `Lean experience must be one of: ${LEAN_LEVELS.join(', ')}.` };
  return { ok: true, app: { github, x: x.replace(/^@/, ''), agent, compute, lean: body.lean, notes: text(body.notes, 1000) } };
}

export function issueBody(app, user) {
  return [
    `GitHub: https://github.com/${app.github} (account created ${user.created_at.slice(0, 10)}, ${user.public_repos} public repos)`,
    app.x ? `X: https://x.com/${app.x}` : 'X: none given',
    `Can commit 2 to 5 days: yes`,
    `Agent: ${quiet(app.agent)}`,
    `Compute: ${quiet(app.compute)}`,
    `Lean experience: ${app.lean}`,
    `Notes: ${quiet(app.notes) || 'none'}`,
  ].join('\n\n');
}

export const BETA_CLOSED = true;
export const BETA_CLOSED_MSG = "Beta applications have now finished.";

export async function handleBetaApply(request, env, { fetchImpl = fetch, now = Date.now(), closed = BETA_CLOSED } = {}) {
  if (closed) return [410, { ok: false, error: BETA_CLOSED_MSG }];
  if (!env.BETA_REPO || !env.GITHUB_BETA_TOKEN) return [503, { ok: false, error: 'Beta applications are not open yet.' }];
  const read = await readJsonLimited(request, { maxBytes: 8 * 1024, maxDepth: 4 });
  if (!read.ok) return [read.status, { ok: false, error: read.error }];
  const v = validate(read.value);
  if (!v.ok) return [400, v];
  const headers = { authorization: `Bearer ${env.GITHUB_BETA_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'lean-directory' };
  const u = await fetchImpl(`${GH}/users/${v.app.github}`, { headers });
  if (u.status === 404) return [400, { ok: false, error: 'No GitHub account has that username.' }];
  if (!u.ok) return [502, { ok: false, error: 'GitHub did not answer. Try again in a minute.' }];
  const user = await u.json();
  if (now - Date.parse(user.created_at) < MIN_ACCOUNT_DAYS * DAY_MS) {
    return [400, { ok: false, error: `GitHub accounts must be at least ${MIN_ACCOUNT_DAYS} days old to take part.` }];
  }
  const res = await fetchImpl(`${GH}/repos/${env.BETA_REPO}/issues`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ title: `Beta application: ${v.app.github}`, body: issueBody(v.app, user), labels: ['beta-application'] }),
  });
  if (!res.ok) return [502, { ok: false, error: 'Could not save the application. Try again in a minute.' }];
  return [200, { ok: true, message: 'Application received. We will reach out on GitHub or X.' }];
}
