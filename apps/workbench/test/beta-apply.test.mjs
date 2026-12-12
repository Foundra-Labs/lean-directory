import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleBetaApply, validate, LEAN_LEVELS } from '../src/beta-apply.mjs';

const ENV = { BETA_REPO: 'owner/private-beta', GITHUB_BETA_TOKEN: 'test-token' };
const NOW = Date.parse('2026-12-10T00:00:00Z');
const good = { github: 'alice-dev', x: '@alice', commit: true, agent: 'Claude Code', compute: 'laptop + Colab', lean: 'some', notes: 'hi @bob <b>' };
const req = (body) => new Request('https://lean.directory/v1/beta/apply', { method: 'POST', body: JSON.stringify(body) });
function gh({ created = '2024-01-01T00:00:00Z', userStatus = 200, issueStatus = 201 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.includes('/users/')) return new Response(JSON.stringify({ created_at: created, public_repos: 3 }), { status: userStatus });
    return new Response('{}', { status: issueStatus });
  };
  return { calls, fetchImpl };
}

test('a valid application becomes one private issue with mentions defused', async () => {
  const g = gh();
  const [status, body] = await handleBetaApply(req(good), ENV, { fetchImpl: g.fetchImpl, now: NOW, closed: false });
  assert.equal(status, 200, JSON.stringify(body));
  const post = g.calls.find((c) => c.init.method === 'POST');
  assert.equal(post.url, 'https://api.github.com/repos/owner/private-beta/issues');
  const issue = JSON.parse(post.init.body);
  assert.match(issue.title, /alice-dev/);
  assert.ok(!/@bob/.test(issue.body) && !/<b>/.test(issue.body));
  assert.ok(!JSON.stringify(body).includes('test-token'));
});

test('closed until the repo and token are configured', async () => {
  const [status] = await handleBetaApply(req(good), {}, { fetchImpl: gh().fetchImpl, now: NOW, closed: false });
  assert.equal(status, 503);
});

test('accounts under 30 days, unknown users and GitHub errors are refused without creating an issue', async () => {
  for (const [opts, want] of [[{ created: '2026-11-20T00:00:00Z' }, 400], [{ userStatus: 404 }, 400], [{ userStatus: 500 }, 502]]) {
    const g = gh(opts);
    const [status] = await handleBetaApply(req(good), ENV, { fetchImpl: g.fetchImpl, now: NOW, closed: false });
    assert.equal(status, want);
    assert.ok(!g.calls.some((c) => c.init.method === 'POST'));
  }
});

test('validation refuses bad handles, no commitment, missing fields, odd levels and the honeypot', () => {
  for (const bad of [
    { ...good, github: 'bad handle' }, { ...good, github: '-x' }, { ...good, commit: false }, { ...good, agent: '' },
    { ...good, lean: 'expert' }, { ...good, x: 'way too long handle here' }, { ...good, website: 'spam' }, [], null,
  ]) assert.equal(validate(bad).ok, false, JSON.stringify(bad));
  assert.equal(validate(good).ok, true);
});

test('the /bounties form sends exactly the fields validate() reads, and its script is a same-origin file', async () => {
  const { BETA_FORM: html } = await import('../src/fund-page.mjs');
  const names = [...html.matchAll(/<(?:input|select|textarea)[^>]*\bname="([a-z]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(names, ['agent', 'commit', 'compute', 'github', 'lean', 'notes', 'website', 'x']);
  for (const l of LEAN_LEVELS) assert.ok(html.includes(`<option value="${l}">`), l);
  // what beta.js builds from a filled form: commit as a boolean, honeypot empty
  const body = { github: 'octocat', x: '', agent: 'Claude Code', compute: 'laptop', lean: 'some', notes: '', website: '', commit: true };
  assert.equal(validate(body).ok, true);
  assert.equal(validate({ ...body, website: 'spam' }).ok, false);
  const js = readFileSync(new URL('../public/beta.js', import.meta.url), 'utf8');
  assert.match(js, /fetch\('\/v1\/beta\/apply'/);
  assert.match(js, /body\.commit = f\.get\('commit'\) === 'on'/);
});

// Catches: the beta form still filing applications after the round finished.
test('closed beta refuses every application with the finished message and files nothing', async () => {
  const g = gh();
  const [status, body] = await handleBetaApply(req(good), ENV, { fetchImpl: g.fetchImpl, now: NOW });
  assert.equal(status, 410);
  assert.equal(body.error, 'Beta applications have now finished.');
  assert.equal(g.calls?.length ?? 0, 0);
});
