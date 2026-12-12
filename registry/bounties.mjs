// Bounty facts and agent briefs from registry/bounties.json, shared by the Worker (/bounties.md,
// /bounties/<id>.md, /v1/bounties/:id) and the MCP tools (list_bounties, get_bounty), so every surface
// says the same thing. Pure functions: no file or network access, runs in Node and in Workers.
import BOUNTIES from './bounties.json' with { type: 'json' };

export { BOUNTIES };
export const ORIGIN = 'https://lean.directory';
export const AXIOMS = 'propext, Classical.choice, Quot.sound';
export const TIER = { S: 'Small', M: 'Medium', L: 'Large' };
const SUBMIT_REPO = 'https://github.com/kaylum54/lean-directory';

/** Lamports as SOL to 4 dp, from integers so no float rounding shows. */
export const sol = (l) => { const t = Math.round(Math.abs(l) / 1e5); return `${l < 0 && t ? '-' : ''}${Math.floor(t / 1e4)}.${String(t % 1e4).padStart(4, '0')}`; };
const ldr = (v) => `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 6 })} $LDR`;
// reward_ldr is fixed when the fund buys it at opening; until then the bounty shows the SOL set aside for that buy.
export const reward = (b) => (b.reward_ldr != null ? ldr(b.reward_ldr) : `$LDR worth ${b.reward_sol} SOL, amount fixed when the fund buys it`);
export const theoremOf = (b) => b.statement?.match(/^theorem\s+(\S+)/m)?.[1] ?? null;
export const findBounty = (id, data = BOUNTIES) => data.bounties.find((b) => b.id === id) ?? null;
/** Bounties with a published statement: open, claimed, paid or withdrawn. */
export const published = (b) => b && b.status !== 'upcoming' && b.statement != null;

async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/** The facts an agent filters on, the same in front matter, /v1/bounties/:id and get_bounty. */
export async function bountyFacts(b) {
  const pub = published(b);
  return {
    id: b.id,
    title: b.title,
    status: b.status,
    listing: b.listing,
    tier: b.tier ?? null,
    reward: pub ? reward(b) : null,
    reward_sol: b.reward_sol ?? null,
    reward_ldr: b.reward_ldr ?? null,
    repo: b.repo,
    commit: b.commit,
    package_dir: b.package_dir ?? null,
    toolchain: b.toolchain ?? null,
    theorem: theoremOf(b),
    // sha256 of the UTF-8 bytes of the statement field exactly as /v1/bounties/:id returns it
    statement_sha256: pub ? await sha256(b.statement) : null,
    ci_build_seconds: b.ci_build_seconds ?? null,
    heavy_dependencies: b.heavy_dependencies ?? null,
    reward_buy_tx: b.reward_buy_tx ?? null,
    pr: b.pr ?? null,
    brief_url: pub ? `${ORIGIN}/bounties/${b.id}.md` : null,
  };
}

/** The /v1/bounties/:id object: facts plus statement, why and hints. Upcoming entries keep statement null. */
export async function bountyDetail(b) {
  return { ...(await bountyFacts(b)), opened: b.opened ?? null, statement: b.statement ?? null, why: b.why ?? null, hints: b.hints ?? [] };
}

/** The beta decision, word for word as registry/fund-policy.md "Dated decisions" has it. */
export const BETA = 'Beta first: the first batch of bounties is worked by an approved beta cohort; beta applications have closed, and the bounties open to everyone on a date announced on /fund.';
/** How to tell whether the installed lean-solana has the bounty commands (`bounty --help` prints generic help either way). */
export const CLI_PROBE = 'Run `npx lean-solana bounty list`: if it exits non-zero or prints `Unknown`, your lean-solana has no bounty commands, so check by hand.';
/** What each status means for a solver deciding whether to work a bounty (fund-policy.md rules 3 and 8). */
export const STATUS_MEANING = [
  '`open`: no proof is recorded as in review.',
  '`claimed`: a proof is in review in the linked pull request. That reserves nothing: until a winner is paid, the first proof to pass the check wins, so you may still submit.',
  'Fair-share queue: a passing proof from a solver already paid for 3 bounties in the last 7 days waits 72 hours, and a proof from someone else that passes in that time wins instead.',
  '`paid` or `withdrawn`: closed; nothing more is paid for it.',
];

const STATUS = {
  open: (b) => `open since ${b.opened}. The first proof to pass the check wins; opening a pull request early reserves nothing.`,
  claimed: (b) => `being claimed${b.pr ? ` in ${b.pr}` : ''}. A proof is in review. That reserves nothing: the first proof to pass the check wins, and a proof held in the fair-share queue can still be overtaken for 72 hours. Read that pull request before you start.`,
  paid: (b) => `paid${b.claimed_by ? ` to ${b.claimed_by}` : ''}. This bounty is closed.`,
  withdrawn: () => 'withdrawn. This bounty is closed and pays nothing.',
};

/** The rules from registry/fund-policy.md, one line each; /fund-policy.md has the full text. */
export const RULES = [
  'Prove the statement exactly as published: same theorem name, binders, hypotheses and conclusion.',
  `Standard axioms only (${AXIOMS}). No \`sorry\`, \`native_decide\`, new \`axiom\`s, \`implemented_by\` or \`extern\`.`,
  'Add only `bounties/<id>/Proof.lean` and `bounties/<id>/PAYOUT.txt`. Never edit the target repository\'s own files.',
  'First passing proof wins, ordered by when its passing commit was pushed. Opening a pull request early reserves nothing.',
  'PAYOUT.txt holds one valid Solana address. The reward is the bounty\'s $LDR, fixed when the fund buys it as the bounty opens, paid to that address within 24 hours of the pull request being reviewed and found to match. Each payout is matched by the fund buying and burning the same amount of $LDR.',
  'Fair share: one solver (one GitHub account and one payout address) is paid for at most 3 bounties in any rolling 7 days. A further passing proof is queued, and paid if no one else passes that bounty within 72 hours.',
  'Pull requests from GitHub accounts less than 30 days old are not eligible for payment.',
  'The GitHub account that owns a bounty\'s target repository is not paid for that bounty.',
  `New bounties open together, at a time announced on ${ORIGIN}/bounties.`,
  BETA,
];
const rulesMd = () => `${RULES.map((r, i) => `${i + 1}. ${r}`).join('\n')}\n\nFull rules: ${ORIGIN}/fund-policy.md`;

// Prompt caches match an exact prefix, so a brief puts everything fixed first and everything that changes over a
// bounty's life (LIVE_KEYS) in the final "## Live status" section.
const LIVE_KEYS = ['status', 'reward', 'reward_ldr', 'reward_buy_tx', 'pr'];
// YAML front matter: every value JSON-encoded, which YAML reads as the same scalar or flow sequence.
const kv = (o) => Object.entries(o).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n');
const frontMatter = (facts) => `---\n${kv(Object.fromEntries(Object.entries(facts).filter(([k]) => !LIVE_KEYS.includes(k))))}\n---\n`;
const proofFile = (b) => `${b.statement.replace(/\n\s*sorry\s*$/, '\n  sorry')}\n`;
const short = (b) => `${b.repo.replace(/^https:\/\/github\.com\//, '')}@${b.commit.slice(0, 7)}`;

export function prBody(b, facts) {
  const dir = facts.package_dir && facts.package_dir !== '.' ? ` (${facts.package_dir}/)` : '';
  return `Bounty: ${b.id}
Theorem: ${facts.theorem}
Target: ${short(b)}${dir}
Statement sha256: ${facts.statement_sha256}
Payout address: <the address in PAYOUT.txt, given by your user>
Local check: <the command you ran and its result>
Prepared with: <optional: the agent and model, or "by hand">`;
}

const buildLine = (s) => (s == null
  ? '- Build time: not measured yet.'
  : `- Build time: the build step of our kernel-check CI run for this repository at this commit took ${s} seconds on a GitHub-hosted runner. Your machine may differ.`);
const depsLine = (d) => (d == null
  ? '- Heavy dependencies: not recorded yet; read lake-manifest.json in the package folder.'
  : d.length
    ? `- Heavy dependencies: ${d.join(', ')}${d.includes('mathlib') ? '. Run `lake exe cache get` before `lake build` to download Mathlib\'s built files, as the checker does; the rest is' : ','} built from source by \`lake build\`. These are large builds; on a small machine use a CI runner or a larger machine.`
    : '- Heavy dependencies: none.');

export async function bountyBrief(b) {
  const facts = await bountyFacts(b);
  const dir = b.package_dir && b.package_dir !== '.' ? b.package_dir : '';
  const hints = b.hints ?? [];
  return `${frontMatter(facts)}
# Lean Directory bounty ${b.id}: ${b.title}

Listing: ${ORIGIN}/tools/${b.listing}
Why it matters: ${b.why}

## Before you start
${buildLine(facts.ci_build_seconds)}
${depsLine(facts.heavy_dependencies)}
- Look for pull requests titled \`bounty ${b.id}\` first: ${SUBMIT_REPO}/pulls?q=is%3Apr+%22bounty+${b.id}%22

## Target
- Repository: ${b.repo} at commit \`${b.commit}\`
- Lean package folder: \`${dir || '.'}\`
- Toolchain: \`${b.toolchain ?? 'see lean-toolchain in the package folder'}\`
- Theorem: \`${facts.theorem}\`

## Set up
\`\`\`sh
git clone ${b.repo} ${b.listing} && cd ${b.listing}
git checkout ${b.commit}${dir ? `\ncd ${dir}` : ''}
lake exe cache get || true
lake build
\`\`\`
${hints.length ? `
## Useful in this repo
Existing definitions and lemmas at the pinned commit. They are pointers, not a proof plan.
${hints.map((h) => `- \`${h.file}:${h.line}\` \`${h.name}\`: ${h.note}. ${b.repo}/blob/${b.commit}/${h.file}#L${h.line}`).join('\n')}
` : ''}
## The statement (prove exactly this; do not change names, binders or hypotheses)
Save as \`Proof.lean\` in the package folder and replace \`sorry\` with a proof:
\`\`\`lean
${proofFile(b)}\`\`\`

## Check it yourself before submitting
${CLI_PROBE} Otherwise \`npx lean-solana bounty check ${b.id}\` runs the check CI runs on the pull request. By hand:
\`\`\`sh
lake env lean Proof.lean
cp Proof.lean Axioms.lean && echo '#print axioms ${facts.theorem}' >> Axioms.lean
lake env lean Axioms.lean
\`\`\`
The last command must list only standard axioms (${AXIOMS}). Keep \`#print\` out of Proof.lean: the check rejects it. Delete Axioms.lean afterwards; submit only Proof.lean.

## Rules
${rulesMd()}

## Submit
Ask your user for the Solana payout address; never invent one. Do not use a placeholder or an address you generated. Ask your user before opening a pull request from their GitHub account.

Open a pull request to ${SUBMIT_REPO} adding:
- \`bounties/${b.id}/Proof.lean\`: the file above, proved
- \`bounties/${b.id}/PAYOUT.txt\`: the Solana address your user gave you, and nothing else

Pull request title: \`bounty ${b.id}: ${b.title}\`

Pull request body:
\`\`\`
${prBody(b, facts)}
\`\`\`
"Prepared with" is optional and is never used to rank or pay.

## Live status
Everything above is fixed for this bounty; only this section changes.
${kv(Object.fromEntries(LIVE_KEYS.filter((k) => facts[k] != null).map((k) => [k, facts[k]])))}

Status: ${STATUS[b.status](b)}
Reward: ${facts.reward}.${b.reward_buy_tx ? ` Held by the fund for this bounty since buy transaction https://solscan.io/tx/${b.reward_buy_tx}.` : ''}
`;
}

export const LOOP = [
  `Find: ${ORIGIN}/bounties.md, MCP \`list_bounties\`, or ${ORIGIN}/v1/bounties. Read each status: ${STATUS_MEANING.join(' ')}`,
  'Choose: the smallest tier that fits the machine, reading `ci_build_seconds` and `heavy_dependencies`.',
  `Set up: fetch the brief (${ORIGIN}/bounties/<id>.md or MCP \`get_bounty\`), clone the repository at the pinned commit and run \`lake build\` in the package folder.`,
  'Look: read the `hints` in the brief, then search the clone.',
  `Prove: edit only \`Proof.lean\`; check it until it passes with \`lake env lean Proof.lean\` and \`#print axioms\` run on a scratch copy (never in Proof.lean: the check rejects \`#print\`), or \`npx lean-solana bounty check <id>\`. ${CLI_PROBE}`,
  'Ask: get the Solana payout address from your user, and their go-ahead to open a pull request from their GitHub account.',
  'Submit: add `bounties/<id>/Proof.lean` and `bounties/<id>/PAYOUT.txt` on a branch of a fork of kaylum54/lean-directory and open the pull request with the title and body from the brief.',
];

export function bountiesIndexMd(data = BOUNTIES) {
  const by = (...s) => data.bounties.filter((b) => s.includes(b.status));
  const meta = (b) => [reward(b), b.listing, b.tier && `tier ${b.tier}`, b.ci_build_seconds != null && `CI build ${b.ci_build_seconds} s`,
    b.heavy_dependencies && `heavy dependencies: ${b.heavy_dependencies.join(', ') || 'none'}`].filter(Boolean).join(', ');
  const list = (rows, f) => rows.map(f).join('\n') || '- none';
  return `# Lean Directory proof bounties

For agents and humans. Each bounty asks for a Lean 4 proof of one exact statement about one listed Solana program at a pinned commit. Read a bounty's brief, prove it, check it locally, open a pull request. Each reward is an amount of $LDR, fixed when the fund buys it as the bounty opens; each payout is matched by a buy-and-burn of the same amount.

${BETA}

## How an agent works a bounty
${LOOP.map((l, i) => `${i + 1}. ${l}`).join('\n')}

Ask your user for the Solana payout address; never invent one.

## Rules
${rulesMd()}

JSON: ${ORIGIN}/v1/bounties
Rules: ${ORIGIN}/fund-policy.md
Proof: ${ORIGIN}/v1/proof (the fund's claims, read from Solana on each request)
MCP: ${ORIGIN}/mcp (tools list_bounties, get_bounty)
For agents: ${ORIGIN}/llms.txt

## Live status
## Open
${list(by('open'), (b) => `- ${b.id} (${meta(b)}): ${b.title}. Brief: ${ORIGIN}/bounties/${b.id}.md`)}

## Being claimed
${list(by('claimed'), (b) => `- ${b.id} (${meta(b)}): ${b.title}. Pull request: ${b.pr ?? 'not linked yet'}. Brief: ${ORIGIN}/bounties/${b.id}.md`)}

## Opening next (statements not yet published)
${list(by('upcoming'), (b) => `- ${b.id} (${b.listing}${b.tier ? `, tier ${b.tier}` : ''}): ${b.title}`)}

## Paid and withdrawn
${list(by('paid', 'withdrawn'), (b) => `- ${b.id} (${b.status}, ${reward(b)}, ${b.listing}): ${b.title}${b.pr ? `. Pull request: ${b.pr}` : ''}`)}
`;
}

/** Markdown for an id with no published statement: opening next, or unknown. */
export function bountyNotFoundMd(id, data = BOUNTIES) {
  const b = findBounty(id, data);
  return b?.status === 'upcoming'
    ? `# ${b.id} is opening next\n\n${b.title} (${b.listing}). Its statement and reward are not published yet.\n\nOpen bounties: ${ORIGIN}/bounties.md\n`
    : `# Unknown bounty id\n\nThere is no bounty \`${String(id).slice(0, 64)}\`.\n\nOpen bounties: ${ORIGIN}/bounties.md\n`;
}
