// /fund and /bounties: the $LDR creator-fee fund and the proof bounties it pays. Every number is computed here
// from registry/fund.json (the chain ledger), registry/fund-spends.json, registry/bounties.json and the
// split table in registry/fund-policy.md (bundled as registry/fund-policy.mjs by scripts/build-registry.mjs).
import FUND from '../../../registry/fund.json' with { type: 'json' };
import SPENDS from '../../../registry/fund-spends.json' with { type: 'json' };
import { FUND_POLICY } from '../../../registry/fund-policy.mjs';
import { BOUNTIES, BETA, TIER, sol, reward, findBounty, published, bountyBrief, bountiesIndexMd, bountyNotFoundMd } from '../../../registry/bounties.mjs';
import { MIN_ACCOUNT_DAYS, LEAN_LEVELS } from './beta-apply.mjs';
import { esc, HTML_HEADERS, ARROW, MARK, CA_BAR, NAV_EXT } from './tool-page.mjs';

export { FUND, SPENDS, BOUNTIES, sol };

const when = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
const tx = (sig) => `<a class="mono" href="https://solscan.io/tx/${esc(sig)}" rel="noopener" aria-label="Transaction ${esc(sig)}">${esc(sig.slice(0, 8))}…${esc(sig.slice(-4))}</a>`;
const link = (href, text) => `<a href="${esc(href)}"${href.startsWith('http') ? ' rel="noopener"' : ''}>${esc(text)}</a>`;
const row = (k, v) => `<li class="tp-row"><span class="tp-k">${k}</span><span class="tp-v">${v}</span></li>`;
const table = (label, head, rows) => `<div class="tp-scroll" role="region" aria-label="${esc(label)}" tabindex="0"><table class="tp-table">
      <thead><tr>${head.map((h) => `<th scope="col"${h.endsWith('SOL') ? ' class="num"' : ''}>${esc(h)}</th>`).join('')}</tr></thead>
      <tbody>${rows.join('')}</tbody>
    </table></div>`;

/** Buckets from the policy's split table: | Bucket | Share | Pays for |. */
export const SPLIT = [...FUND_POLICY.matchAll(/^\| ([^|]+?) \| (\d+)% \| ([^|]+?) \|$/gm)].map(([, bucket, p, pays]) => ({ bucket, percent: Number(p), pays }));

const TOTALS = [
  ['feesIn', 'Creator fees accrued to the fee account'],
  ['claimed', 'Claimed into the fund wallet'],
  ['spentOut', 'Spent out of the fund wallet'],
  ['boughtLdr', 'SOL used to buy $LDR'],
  ['soldLdr', 'SOL received from selling $LDR'],
  ['otherIn', 'Other SOL received'],
];
const KINDS = { 'fees-in': 'Fees accrued', claim: 'Claimed', buy: '$LDR buy', sell: '$LDR sell', out: 'Spend', dust: 'Dust', 'in-other': 'Other in', other: 'Other', failed: 'Failed' };
const newestFirst = (rows) => [...rows].sort((a, b) => b.time.localeCompare(a.time));

// Which $LDR buys were for bounties: reward buys and matched buy-and-burn buys are named in registry/bounties.json.
const BUYS = [['bountyReward', 'for bounty rewards'], ['matched', 'for matched buy-and-burns'], ['other', 'not for a bounty (listed under Spends)']];
const purposeOf = (bounties) => {
  const reward = new Set(bounties.map((b) => b.reward_buy_tx).filter(Boolean));
  const matched = new Set(bounties.flatMap((b) => b.buy_txs ?? []));
  return (sig) => (reward.has(sig) ? 'bountyReward' : matched.has(sig) ? 'matched' : 'other');
};

export function fundPayload(bounties = BOUNTIES.bounties) {
  const split = SPLIT.map((s) => { const l = Math.floor((FUND.walletBalance * s.percent) / 100); return { ...s, lamports: l, sol: sol(l) }; });
  const purpose = purposeOf(bounties);
  const rows = newestFirst(FUND.rows).map((r) => (r.kind === 'buy' ? { ...r, purpose: purpose(r.sig) } : r));
  const buys = Object.fromEntries(BUYS.map(([k]) => {
    const l = rows.filter((r) => r.purpose === k && !r.failed).reduce((a, r) => a + r.lamports, 0);
    return [k, { lamports: l, sol: sol(l) }];
  }));
  return {
    ok: true,
    wallet: FUND.wallet,
    mint: FUND.mint,
    feePda: FUND.feePda,
    readAt: FUND.readAt,
    walletBalance: { lamports: FUND.walletBalance, sol: sol(FUND.walletBalance) },
    totals: Object.fromEntries(Object.entries(FUND.totals).map(([k, v]) => [k, k === 'dustTxs' ? v : { lamports: v, sol: sol(v) }])),
    buys,
    split,
    splitBasis: 'Each bucket\'s share of the wallet balance at readAt. Every bucket sits in the one fund wallet until a Squads vault exists.',
    rows,
    spends: SPENDS.entries,
    policy: 'registry/fund-policy.md',
  };
}

export function bountiesPayload(data = BOUNTIES) {
  return { ok: true, ...data, bounties: data.bounties.map((b) => ({ ...b, burn_ldr: b.reward_ldr ?? null })) };
}

// The policy file's Markdown subset: headings, paragraphs, - and 1. lists, one table, **bold** and `code`.
const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
function markdown(md) {
  const out = [];
  let list = null;
  let rows = null;
  const close = () => {
    if (list) out.push(`</${list}>`);
    if (rows) out.push(table('Policy split', rows[0], rows.slice(1).map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`)));
    list = rows = null;
  };
  for (const line of md.split('\n')) {
    let m;
    if ((m = line.match(/^(#{1,2}) (.+)/))) { close(); out.push(m[1] === '#' ? `<h2 class="sec-h" id="policy-h">${inline(m[2])}</h2>` : `<h3>${inline(m[2])}</h3>`); }
    else if (line.startsWith('|')) { if (list) close(); const cells = line.slice(1, -1).split('|').map((c) => c.trim()); if (!/^-+$/.test(cells[0])) (rows ??= []).push(cells); }
    else if ((m = line.match(/^(?:(\d+)\.|-) (.+)/))) { const tag = m[1] ? 'ol' : 'ul'; if (list !== tag) { close(); list = tag; out.push(`<${tag} class="tp-note">`); } out.push(`<li>${inline(m[2])}</li>`); }
    else if (line.trim()) { close(); out.push(`<p class="tp-note">${inline(line)}</p>`); }
    else close();
  }
  close();
  return out.join('\n    ');
}

function page({ path, title, desc, h1, lede, json, nav, body }) {
  const url = `https://lean.directory${path}`;
  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${url}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="https://lean.directory/og.png">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="twitter:image" content="https://lean.directory/og.png">
<script src="/theme.js"></script>
<link rel="icon" type="image/svg+xml" href="/mark.svg">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&family=Newsreader:opsz,wght@6..72,400&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/tokens.css">
<link rel="stylesheet" href="/styles.css">
<link rel="stylesheet" href="/tool.css">
</head>
<body>
${CA_BAR}
<header class="band">
  <nav class="nav" aria-label="Main">
    <a class="brand" href="/" aria-label="Lean Directory home">${MARK}</a>
    <span class="nav-gap"></span>
    <a class="nav-link" href="/#registry">Registry</a>
    <a class="nav-link" href="/programs">Programs</a>
    <a class="nav-link" href="/statements">Statements</a>
    ${nav}
    <a class="nav-link" href="${json}">JSON${ARROW}</a>
    ${NAV_EXT}
  </nav>
  <div class="tp-hero">
    <h1 class="tp-h1">${esc(h1)}</h1>
    <p class="tp-lede">${lede}</p>
  </div>
  <div class="band-rule" aria-hidden="true"></div>
</header>
<main class="main tp-main">
  ${body}
</main>
<footer class="foot">
  <p><a href="/">Lean Directory</a> is independent and not affiliated with the Lean FRO or the Solana Foundation.</p>
</footer>
</body>
</html>`;
  return new Response(html, { status: 200, headers: HTML_HEADERS });
}

export function renderFundPage(bounties) {
  const f = fundPayload(bounties);
  const split = f.split.map((s) => `<tr><td>${esc(s.bucket)}</td><td>${s.percent}%</td><td class="num">${s.sol} SOL</td><td class="wrap">${esc(s.pays)}</td></tr>`);
  const ledger = f.rows.map((r) => `<tr><td>${esc(when(r.time).slice(0, -4))}</td><td>${esc(KINDS[r.kind] ?? r.kind)}${r.purpose ? `, ${esc(BUYS.find(([k]) => k === r.purpose)[1])}` : ''}${r.failed ? ' (failed)' : ''}</td><td class="num">${sol(r.lamports)} SOL</td><td>${tx(r.sig)}</td></tr>`);
  const spends = f.spends.map((e) => `<tr><td>${esc(e.date)}</td><td>${esc(e.kind)}</td><td class="wrap">${esc(e.what)}</td><td>${tx(e.sig)}</td><td>${e.receipt ? link(e.receipt, 'Receipt') : 'None'}</td></tr>`);
  return page({
    path: '/fund',
    title: 'Fund · Lean Directory',
    desc: 'The Lean Directory fund: creator fees from $LDR, read from Solana mainnet, with its split, ledger, spends and policy.',
    h1: 'Fund',
    lede: 'Creator fees from $LDR are claimed into one wallet. This page shows its balance, every transaction, every spend and the policy that governs them, all read from Solana mainnet. It makes no forecast of fees.',
    json: '/v1/fund',
    nav: '<a class="nav-link" href="/bounties">Bounties</a>',
    body: `<section class="sec" aria-labelledby="bal-h">
    <h2 class="sec-h" id="bal-h">Balance</h2>
    <ul class="tp-facts">
      ${row('Fund wallet', `<a class="mono" href="https://solscan.io/account/${esc(f.wallet)}" rel="noopener">${esc(f.wallet)}</a>`)}
      ${row('Fee mint ($LDR)', `<a class="mono" href="https://solscan.io/token/${esc(f.mint)}" rel="noopener">${esc(f.mint)}</a>`)}
      ${row('Wallet balance', `${f.walletBalance.sol} SOL`)}
      ${TOTALS.map(([k, label]) => row(esc(label), `${f.totals[k].sol} SOL`)).join('\n      ')}
      ${BUYS.map(([k, label]) => row(esc(`SOL used to buy $LDR ${label}`), `${f.buys[k].sol} SOL`)).join('\n      ')}
      ${row('Dust transfers', esc(f.totals.dustTxs))}
    </ul>
    <p class="tp-note">Read from mainnet at ${esc(when(f.readAt))} by scripts/fund-ledger.mjs. SOL is rounded to 4 decimal places from lamports.</p>
  </section>
  <section class="sec" aria-labelledby="split-h">
    <h2 class="sec-h" id="split-h">Shares of today's balance</h2>
    ${table('Shares of today\'s balance', ['Bucket', 'Share', 'Amount SOL', 'Pays for'], split)}
    <p class="tp-note">The policy splits each claim as it lands. Until the fund has a Squads vault, every bucket sits in the one fund wallet above, so each amount here is that bucket's share of the balance read at ${esc(when(f.readAt))}, rounded down to the lamport.</p>
  </section>
  <section class="sec" aria-labelledby="ledger-h">
    <h2 class="sec-h" id="ledger-h">Ledger <span class="st-dim">${f.rows.length}</span></h2>
    ${table('Ledger', ['Time (UTC)', 'Kind', 'Amount SOL', 'Transaction'], ledger)}
    <p class="tp-note">Newest first. Fees accrued is what reached the fee account; Claimed is what moved into the fund wallet.</p>
  </section>
  <section class="sec" aria-labelledby="spends-h">
    <h2 class="sec-h" id="spends-h">Spends <span class="st-dim">${f.spends.length}</span></h2>
    ${f.spends.length ? table('Spends', ['Date', 'Kind', 'What', 'Transaction', 'Receipt'], spends) : '<p class="tp-note">No spends yet.</p>'}
  </section>
  <section class="sec tp-md" aria-labelledby="policy-h">
    ${markdown(FUND_POLICY)}
  </section>`,
  });
}

const repoAt = (b) => link(`${b.repo}/tree/${b.commit}`, `${b.repo.replace(/^https:\/\/github\.com\//, '')}@${b.commit.slice(0, 7)}`);

const card = (b) => `<li class="st" id="${esc(b.id)}">
      <h3 class="st-text">${esc(b.title)}</h3>
      <p class="tp-note"><strong>${esc(reward(b))}</strong> · ${link(`/tools/${b.listing}`, b.listing)} · ${repoAt(b)} · <a class="mono" href="/bounties/${esc(b.id)}.md">agent brief</a> · ${b.status === 'claimed' ? `being claimed${b.pr ? ` in ${link(b.pr, 'this pull request')}` : ''}` : `open since ${esc(b.opened)}`}${b.reward_buy_tx ? ` · reward bought in ${tx(b.reward_buy_tx)}` : ''}<br>After payout the fund buys and burns the same amount of $LDR.</p>
      <p class="tp-note">${[
        b.tier && `Difficulty: ${esc(TIER[b.tier])}`,
        `CI build: ${b.ci_build_seconds != null ? `${esc(b.ci_build_seconds)} seconds` : 'not measured yet'}`,
        b.heavy_dependencies && `Heavy dependencies: ${esc(b.heavy_dependencies.join(', ') || 'none')}`,
      ].filter(Boolean).join(' · ')}</p>
      <pre class="code code-body tp-code">${esc(b.statement)}</pre>
      <p class="tp-note">${esc(b.why)}</p>${b.hints?.length ? `
      <ul class="tp-note">${b.hints.map((h) => `<li>${link(`${b.repo}/blob/${b.commit}/${h.file}#L${h.line}`, `${h.file}:${h.line}`)} <code>${esc(h.name)}</code>: ${esc(h.note)}</li>`).join('')}</ul>` : ''}
    </li>`;

const histRow = (b) => `<tr><td class="wrap" id="${esc(b.id)}">${esc(b.title)}</td><td>${link(`/tools/${b.listing}`, b.listing)}</td><td>${esc(reward(b))}</td><td>${esc(b.status === 'paid' ? 'Paid' : 'Withdrawn')}</td><td>${[
  b.claimed_by && esc(b.claimed_by),
  b.pr && link(b.pr, 'Pull request'),
  b.receipt && link(b.receipt, 'Receipt'),
  b.paid_tx && `Payout ${tx(b.paid_tx)}`,
  ...(b.buy_txs ?? []).map((s) => `Buy ${tx(s)}`),
  b.burn_tx && `Burn ${tx(b.burn_tx)}`,
].filter(Boolean).join('<br>') || 'None'}</td></tr>`;

// Posts JSON to /v1/beta/apply via /beta.js (script-src 'self'); the hidden `website` field is the honeypot.
const BETA_FORM = `<section class="sec" id="beta" aria-labelledby="beta-h">
    <h2 class="sec-h" id="beta-h">Join the beta</h2>
    <p class="tp-note">The first batch of bounties goes to a small group who can run their agent and compute on them for 2 to 5 days. Answers go to a private list that only the Lean Directory team reads. Your GitHub account must be at least ${MIN_ACCOUNT_DAYS} days old.</p>
    <form class="bf" id="beta-form" novalidate>
      <label class="bf-f"><span>GitHub username</span><input name="github" required maxlength="39" autocomplete="username" spellcheck="false"></label>
      <label class="bf-f"><span>X handle <span class="st-dim">(optional)</span></span><input name="x" maxlength="16" spellcheck="false"></label>
      <label class="bf-f"><span>Which agent will you run?</span><input name="agent" required maxlength="200" placeholder="For example Claude Code with Opus"></label>
      <label class="bf-f"><span>What compute?</span><input name="compute" required maxlength="200" placeholder="For example a 64 GB workstation, or cloud runners"></label>
      <label class="bf-f"><span>Lean experience</span><select name="lean" required><option value="">Choose one</option>${LEAN_LEVELS.map((l) => `<option value="${esc(l)}">${esc(l)}</option>`).join('')}</select></label>
      <label class="bf-f"><span>Anything else? <span class="st-dim">(optional)</span></span><textarea name="notes" maxlength="1000" rows="3"></textarea></label>
      <label class="bf-hp" aria-hidden="true">Website <input name="website" tabindex="-1" autocomplete="off"></label>
      <label class="bf-c"><input type="checkbox" name="commit" required> I can run my agent and compute on bounties for 2 to 5 days during the beta.</label>
      <button class="bf-b" type="submit">Apply</button>
      <p class="tp-note" id="beta-status" role="status" aria-live="polite"></p>
      <noscript><p class="tp-note">The form needs JavaScript. Agents can POST the same fields as JSON to <code>/v1/beta/apply</code>.</p></noscript>
    </form>
  </section>
  <script src="/beta.js" defer></script>`;

export function renderBountiesPage(data = BOUNTIES) {
  const open = data.bounties.filter((b) => b.status === 'open' || b.status === 'claimed');
  const done = data.bounties.filter((b) => b.status === 'paid' || b.status === 'withdrawn');
  const next = data.bounties.filter((b) => b.status === 'upcoming');
  return page({
    path: '/bounties',
    title: 'Proof bounties · Lean Directory',
    desc: 'Proof bounties paid in $LDR from the Lean Directory fund: one Lean statement about one listed program at one commit, kernel-checked in CI.',
    h1: 'Proof bounties',
    lede: `Each bounty is one property of one listed program at one commit, written as a Lean statement. Each reward is an amount of $LDR that the ${link('/fund', 'fund')} buys when the bounty opens, which fixes it. The first passing proof is paid that amount, and each payout is matched by the fund buying and burning the same amount of $LDR.`,
    json: '/v1/bounties',
    nav: '<a class="nav-link" href="/fund">Fund</a>',
    body: `${BETA_FORM}<section class="sec" aria-labelledby="claim-h">
    <h2 class="sec-h" id="claim-h">How to claim</h2>
    <ol class="tp-note">
      <li>Open a pull request to ${link('https://github.com/kaylum54/lean-directory', 'kaylum54/lean-directory')} adding <code>bounties/&lt;id&gt;/Proof.lean</code> (the exact statement, proved) and <code>bounties/&lt;id&gt;/PAYOUT.txt</code> (your Solana address).</li>
      <li>The proof is kernel-checked against the pinned commit, using only Lean's standard axioms (<code>propext</code>, <code>Classical.choice</code>, <code>Quot.sound</code>). No <code>sorry</code>, no <code>native_decide</code>, no new axioms.</li>
      <li>The first proof to pass the check wins, by when its passing commit was pushed. Payout is the bounty's $LDR, within 24 hours of the pull request being reviewed and found to match.</li>
    </ol>
    <p class="tp-note">${esc(BETA)}</p>
    <p class="tp-note">The full rules are in the ${link('/fund#policy-h', 'fund policy')}.</p>
  </section>
  <section class="sec" aria-labelledby="agent-h">
    <h2 class="sec-h" id="agent-h">Using an agent</h2>
    <p class="tp-note">Point it at <a class="mono" href="/bounties.md">lean.directory/bounties.md</a>. Every open bounty has a plain-text brief with the repository, commit, toolchain, setup commands, the statement as a ready <code>Proof.lean</code>, the axiom check and how to submit. Agents can also start from <a class="mono" href="/llms.txt">lean.directory/llms.txt</a> or the MCP tools <code>list_bounties</code> and <code>get_bounty</code> at <code>lean.directory/mcp</code>.</p>
  </section>
  <section class="sec" aria-labelledby="open-h">
    <h2 class="sec-h" id="open-h">Open <span class="st-dim">${open.length}</span></h2>
    ${open.length ? `<ol class="st-list">${open.map(card).join('')}</ol>` : '<p class="tp-note">No open bounties yet.</p>'}
  </section>
  <section class="sec" aria-labelledby="next-h">
    <h2 class="sec-h" id="next-h">Opening next <span class="st-dim">${next.length}</span></h2>
    ${next.length ? `<p class="tp-note">Each of these is checked and in final review. The exact statement and reward are published when it opens, as the bounty bucket grows.</p>
    ${table('Bounties opening next', ['Bounty', 'Listing', 'Difficulty'], next.map((b) => `<tr class="st-dim"><td class="wrap" id="${esc(b.id)}">${esc(b.title)}</td><td>${link(`/tools/${b.listing}`, b.listing)}</td><td>${esc(TIER[b.tier] ?? '')}</td></tr>`))}` : '<p class="tp-note">None queued.</p>'}
  </section>
  <section class="sec" aria-labelledby="hist-h">
    <h2 class="sec-h" id="hist-h">Paid and withdrawn <span class="st-dim">${done.length}</span></h2>
    ${done.length ? table('Paid and withdrawn bounties', ['Bounty', 'Listing', 'Reward', 'Status', 'Solver and transactions'], done.map(histRow)) : '<p class="tp-note">None yet.</p>'}
  </section>`,
  });
}

// Agent briefs: plain Markdown an agent can fetch and start from (text built in registry/bounties.mjs).
const MD_HEADERS = { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'public, max-age=300' };
const md = (text, status = 200) => new Response(text, { status, headers: MD_HEADERS });

/** /bounties.md, or /bounties/<id>.md: a brief for a published bounty, a Markdown 404 for anything else. */
export async function renderBountyMd(id, data = BOUNTIES) {
  if (id === undefined) return md(bountiesIndexMd(data));
  const b = findBounty(id, data);
  return published(b) ? md(await bountyBrief(b)) : md(bountyNotFoundMd(id, data), 404);
}

export const renderPolicyMd = () => md(FUND_POLICY);
