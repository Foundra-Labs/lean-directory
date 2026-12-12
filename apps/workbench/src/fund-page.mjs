// /fund and /bounties: the $LDR creator-fee fund and the proof bounties it pays. Every number is computed here
// from registry/fund.json (the chain ledger), registry/fund-spends.json, registry/bounties.json and the
// split table in registry/fund-policy.md (bundled as registry/fund-policy.mjs by scripts/build-registry.mjs).
import FUND from '../../../registry/fund.json' with { type: 'json' };
import SPENDS from '../../../registry/fund-spends.json' with { type: 'json' };
import { FUND_POLICY } from '../../../registry/fund-policy.mjs';
import { BOUNTIES, BETA, TIER, RULES, CLI_PROBE, sol, reward, findBounty, published, bountyFacts, bountyBrief, bountiesIndexMd, bountyNotFoundMd } from '../../../registry/bounties.mjs';
import { MIN_ACCOUNT_DAYS, LEAN_LEVELS, BETA_CLOSED, BETA_CLOSED_MSG } from './beta-apply.mjs';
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
const KINDS = { 'fees-in': 'Fees accrued', claim: 'Claimed', buy: '$LDR buy', sell: '$LDR sell', lock: '$LDR locked', out: 'Spend', dust: 'Dust', 'in-other': 'Other in', other: 'Other', failed: 'Failed',
  bounty_account: 'Bounty account opened', reward_buy: 'Bounty reward bought', payout: 'Bounty paid (x402)', burn_account: 'Burn account opened', burn: '$LDR burned',
  claim_and_out: 'Claimed, with money out', 'in-ldr': '$LDR received', sponsor: 'Payout sponsor spend' };
const newestFirst = (rows) => [...rows].sort((a, b) => b.time.localeCompare(a.time));

// b-rehearsal is an operational self-test of the payout rail (fund policy, 12 Dec 2026), never a bounty. Its rows are
// those the chain ties to it (row.bounty) or whose spends entry names it.
export const SELF_TEST = 'b-rehearsal';
const SELF_KINDS = { bounty_account: 'reward account opened and funded', reward_buy: 'reward account funded', payout: 'payout (x402)', buy: '$LDR buy', burn_account: 'burn account funded', burn: '$LDR burned', out: 'sponsor float', sponsor: 'recipient account created by the sponsor' };
export const SELF_TEST_NOTE = 'b-rehearsal (12 Dec 2026) was an operational self-test of the payout rail, not a bounty: it paid 1 $LDR to a wallet the fund controls. Its proof hash 077d2116cc8bf4f717e2bcf0ab2c075bd4abfa27bfbbb34d2c66312e65f1b98e is a stand-in, the sha256 of the repository\'s LICENSE file at commit c9c1ec5, not a Lean proof. Rule 5 spreads a matching buy over 12 to 24 hours; for this self-test it was one swap, 2 minutes 42 seconds after the payout, and it bought more than 1 $LDR. The burn was exactly 1 $LDR.';

// Which $LDR buys were for bounties: reward buys and matched buy-and-burn buys are named in registry/bounties.json.
const BUYS = [['bountyReward', 'for bounty rewards'], ['matched', 'for matched buy-and-burns'], ['selfTest', 'for the b-rehearsal self-test'], ['other', 'not for a bounty (listed under Spends)']];
const purposeOf = (bounties) => {
  const reward = new Set(bounties.map((b) => b.reward_buy_tx).filter(Boolean));
  const matched = new Set(bounties.flatMap((b) => b.buy_txs ?? []));
  return (sig) => (reward.has(sig) ? 'bountyReward' : matched.has(sig) ? 'matched' : 'other');
};

/** A receipt is a link only when it is a URL; a proof hash is shown as text (a bare hash as href resolves to a 404). */
export const receiptCell = (r) => (!r ? 'None' : /^https:\/\//.test(r) ? link(r, 'Receipt') : `<span class="mono">${esc(r)}</span>`);

export function fundPayload(bounties = BOUNTIES.bounties) {
  const split = SPLIT.map((s) => { const l = Math.floor((FUND.walletBalance * s.percent) / 100); return { ...s, lamports: l, sol: sol(l) }; });
  const purpose = purposeOf(bounties);
  const selfTest = new Set([...FUND.rows.filter((r) => r.bounty === SELF_TEST), ...SPENDS.entries.filter((e) => e.bounty === SELF_TEST)].map((r) => r.sig));
  const rows = newestFirst(FUND.rows).map((r) => (selfTest.has(r.sig) ? { ...r, selfTest: true, ...(r.kind === 'buy' && { purpose: 'selfTest' }) } : r.kind === 'buy' ? { ...r, purpose: purpose(r.sig) } : r));
  const buys = Object.fromEntries(BUYS.map(([k]) => {
    // reward_buy rows are bounty reward buys too, so the breakdown sums to totals.boughtLdr (Neon F4).
    const l = rows.filter((r) => (r.kind === 'reward_buy' && !r.selfTest ? 'bountyReward' : r.purpose) === k && !r.failed).reduce((a, r) => a + r.lamports, 0);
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

export function page({ path, title, desc, h1, lede, json, nav, body, md, small, status = 200 }) {
  const url = `https://lean.directory${path}`;
  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${url}">${md ? `
<link rel="alternate" type="text/markdown" href="${esc(md)}">` : ''}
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
    <h1 class="tp-h1${small ? ' tp-h1-s' : ''}">${esc(h1)}</h1>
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
  return new Response(html, { status, headers: HTML_HEADERS });
}

/** A ledger row's kind as /fund shows it. */
export const ledgerKind = (r) => (r.selfTest ? `Self-test ${SELF_TEST}, not a bounty: ${SELF_KINDS[r.kind] ?? KINDS[r.kind] ?? r.kind}${r.failed ? ' (failed)' : ''}` : `${KINDS[r.kind] ?? r.kind}${r.purpose ? `, ${BUYS.find(([k]) => k === r.purpose)[1]}` : ''}${r.failed ? ' (failed)' : ''}${r.legs ? `: ${r.legs.map((l) => `${KINDS[l.kind] ?? l.kind} ${l.bounty}`).join('; ')}` : ''}`);

export function renderFundPage(bounties) {
  const f = fundPayload(bounties);
  const split = f.split.map((s) => `<tr><td>${esc(s.bucket)}</td><td>${s.percent}%</td><td class="num">${s.sol} SOL</td><td class="wrap">${esc(s.pays)}</td></tr>`);
  const ledger = f.rows.map((r) => `<tr><td>${esc(when(r.time).slice(0, -4))}</td><td>${esc(ledgerKind(r))}</td><td class="num">${sol(r.lamports)} SOL</td><td>${tx(r.sig)}</td></tr>`);
  const spends = f.spends.map((e) => `<tr><td>${esc(e.date)}</td><td>${esc(e.kind)}</td><td class="wrap">${esc(e.what)}</td><td>${tx(e.sig)}</td><td>${receiptCell(e.receipt)}</td></tr>`);
  return page({
    path: '/fund',
    title: 'Fund · Lean Directory',
    desc: 'The Lean Directory fund: creator fees from $LDR, read from Solana mainnet, with its split, ledger, spends and policy.',
    h1: 'Fund',
    lede: 'Creator fees from $LDR are claimed into one wallet. This page shows its balance, every transaction, every spend and the policy that governs them, all read from Solana mainnet. It makes no forecast of fees. Each claim about the fund is checked against the chain on <a href="/proof">/proof</a>.',
    json: '/v1/fund',
    nav: '<a class="nav-link" href="/bounties">Bounties</a>\n    <a class="nav-link" href="/proof">Proof</a>',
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
    ${f.spends.some((e) => e.bounty === SELF_TEST) ? `<p class="tp-note" id="self-test">${esc(SELF_TEST_NOTE)}</p>` : ''}
  </section>
  <section class="sec tp-md" aria-labelledby="policy-h">
    ${markdown(FUND_POLICY)}
  </section>`,
  });
}

const tier = (b) => (b.tier ? `Tier ${esc(TIER[b.tier] ?? b.tier)}` : '');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
// `prs` (pull request URLs in progress) is optional in bounties.json; with no `prs` anywhere the count is not shown.
const prCount = (bs) => (bs.some((b) => Array.isArray(b.prs)) ? bs.reduce((a, b) => a + (b.prs?.length ?? 0), 0) : null);
const isOpen = (b) => b.status === 'open' || b.status === 'claimed';
const COPY_IC = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';

const openRow = (b) => `<li id="${esc(b.id)}"><a class="row bt-row" href="/bounties/${esc(b.id)}">
        <span class="bt-t">${esc(b.title)}</span>
        <span class="bt-m">${[
          esc(b.listing),
          tier(b),
          esc(reward(b)),
          b.status === 'claimed' && 'A proof is in review',
          b.prs?.length && plural(b.prs.length, 'pull request in progress', 'pull requests in progress'),
          BETA && 'Beta batch',
        ].filter(Boolean).join('<span aria-hidden="true"> · </span><span class="sr">, </span>')}</span>
      </a></li>`;
const nextRow = (b) => `<li class="bt-item" id="${esc(b.id)}"><span class="bt-t">${esc(b.title)}</span><span class="bt-m">${link(`/tools/${b.listing}`, b.listing)}${b.tier ? ` · ${tier(b)}` : ''}</span></li>`;

/** How to claim, as the policy says it; `id` and `title` fill in the pull request title. */
const claimSteps = (id, title) => `<ol class="tp-note">
      <li>Open a pull request to ${link('https://github.com/kaylum54/lean-directory', 'kaylum54/lean-directory')} titled <code>bounty ${esc(id)}: ${esc(title)}</code>, adding <code>bounties/${esc(id)}/Proof.lean</code> (the exact statement, proved) and <code>bounties/${esc(id)}/PAYOUT.txt</code> (one Solana address, yours).</li>
      <li>Standard axioms only (<code>propext</code>, <code>Classical.choice</code>, <code>Quot.sound</code>): no <code>sorry</code>, no <code>native_decide</code>, no new axioms. The proof is reviewed against the pinned commit.</li>
      <li>${esc(RULES[3])} The bounty's $LDR is paid within 24 hours of the pull request being reviewed and found to match.</li>
      <li>${esc(RULES[5])}</li>
    </ol>`;

const histRow = (b) => `<tr><td class="wrap" id="${esc(b.id)}">${esc(b.title)}</td><td>${link(`/tools/${b.listing}`, b.listing)}</td><td>${esc(reward(b))}</td><td>${esc(b.status === 'paid' ? 'Paid' : 'Withdrawn')}</td><td>${[
  b.claimed_by && esc(b.claimed_by),
  b.pr && link(b.pr, 'Pull request'),
  b.receipt && receiptCell(b.receipt),
  b.paid_tx && `Payout ${tx(b.paid_tx)}`,
  ...(b.buy_txs ?? []).map((s) => `Buy ${tx(s)}`),
  b.burn_tx && `Burn ${tx(b.burn_tx)}`,
].filter(Boolean).join('<br>') || 'None'}</td></tr>`;

// Posts JSON to /v1/beta/apply via /beta.js (script-src 'self'); the hidden `website` field is the honeypot.
export const BETA_FORM = `<section class="sec" id="beta" aria-labelledby="beta-h">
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
  </section>`;

export function renderBountiesPage(data = BOUNTIES) {
  const open = data.bounties.filter(isOpen);
  const paid = data.bounties.filter((b) => b.status === 'paid');
  const withdrawn = data.bounties.filter((b) => b.status === 'withdrawn');
  const next = data.bounties.filter((b) => b.status === 'upcoming');
  const prs = prCount(open);
  const fig = (n, label) => `<div><dt>${esc(label)}</dt><dd>${esc(n)}</dd></div>`;
  const tab = (id, label, n) => `<a class="bt-tab" href="#${id}" id="tab-${id}">${label} <span class="st-dim">${n}</span></a>`;
  return page({
    path: '/bounties',
    title: 'Proof bounties · Lean Directory',
    desc: 'Proof bounties paid in $LDR from the Lean Directory fund: one Lean statement about one listed program at one commit, reviewed against that commit.',
    h1: 'Proof bounties',
    lede: `Each bounty is one property of one listed program at one commit, written as a Lean statement. Each reward is an amount of $LDR that the ${link('/fund', 'fund')} buys when the bounty opens, which fixes it. The first passing proof is paid that amount, and each payout is matched by the fund buying and burning the same amount of $LDR.`,
    json: '/v1/bounties',
    md: '/bounties.md',
    nav: '<a class="nav-link" href="/fund">Fund</a>\n    <a class="nav-link" href="/proof">Proof</a>',
    body: `${BETA_CLOSED ? `<section class="sec" id="beta" aria-labelledby="beta-h">
    <h2 class="sec-h" id="beta-h">Beta</h2>
    <p class="tp-note">${esc(BETA_CLOSED_MSG)}</p>
  </section>` : BETA_FORM}
  <section class="sec" aria-labelledby="list-h">
    <h2 class="sec-h" id="list-h">Listing bounties</h2>
    <dl class="bt-figs">
      ${[fig(open.length, 'Open'), prs != null && fig(prs, 'Pull requests in progress'), fig(paid.length, 'Paid')].filter(Boolean).join('\n      ')}
    </dl>
    <div class="bt-tabs" id="bt-tabs">
      <div class="bt-tablist" aria-label="Bounty lists">
        ${tab('open', 'Open', open.length)}
        ${tab('next', 'Opening next', next.length)}
        ${tab('paid', 'Paid', paid.length)}
      </div>
      <section class="bt-panel" id="open" aria-labelledby="tab-open">
        ${open.length ? `<ul class="table bt-list">${open.map(openRow).join('')}</ul>` : '<p class="tp-note">No open bounties yet.</p>'}
      </section>
      <section class="bt-panel" id="next" aria-labelledby="tab-next">
        ${next.length ? `<p class="tp-note">Each of these is checked and in final review. The exact statement and reward are published when it opens.</p>
        <ul class="table bt-list">${next.map(nextRow).join('')}</ul>` : '<p class="tp-note">None queued.</p>'}
      </section>
      <section class="bt-panel" id="paid" aria-labelledby="tab-paid">
        ${paid.length ? table('Paid bounties', ['Bounty', 'Listing', 'Reward', 'Status', 'Solver and transactions'], paid.map(histRow)) : '<p class="tp-note">None yet. A paid bounty moves here with its pull request, check run, payout and burn transactions.</p>'}${withdrawn.length ? `
        <h3 class="bt-h3">Withdrawn <span class="st-dim">${withdrawn.length}</span></h3>
        ${table('Withdrawn bounties', ['Bounty', 'Listing', 'Reward', 'Status', 'Solver and transactions'], withdrawn.map(histRow))}` : ''}
      </section>
    </div>
  </section>
  <section class="sec bt-core" aria-labelledby="core-h">
    <h2 class="sec-h" id="core-h">Core programs</h2>
    <p class="tp-note">A separate track for properties of Solana's core programs. The first core-track bounties, on SPL Token, are being prepared. Their statements and rewards are published here when they open.</p>
  </section>
  <section class="sec" aria-labelledby="claim-h">
    <h2 class="sec-h" id="claim-h">How to claim</h2>
    ${claimSteps('<id>', '<title>')}
    <p class="tp-note">${esc(BETA)} The full rules are in the ${link('/fund#policy-h', 'fund policy')}.</p>
  </section>
  <section class="sec" aria-labelledby="agent-h">
    <h2 class="sec-h" id="agent-h">Using an agent</h2>
    <p class="tp-note">Point it at <a class="mono" href="/bounties.md">/bounties.md</a> or <a class="mono" href="/llms.txt">/llms.txt</a>, or the MCP tools <code>list_bounties</code> and <code>get_bounty</code> at <code>lean.directory/mcp</code>. Each bounty page links its own brief. <code>npx lean-solana bounty check &lt;id&gt;</code> checks a proof on your machine before you submit. <a class="mono" href="/v1/proof">/v1/proof</a> reads the fund's claims from the chain, as ${link('/proof', '/proof')} does.</p>
  </section>
  <script src="/beta.js" defer></script>
  <script src="/bounties.js" defer></script>`,
  });
}

/** /bounties/<id>: one published bounty. Opening-next and unknown ids get a 404 page that links back. */
export async function renderBountyPage(id, data = BOUNTIES) {
  const b = findBounty(id, data);
  if (!published(b)) {
    const up = b?.status === 'upcoming';
    return page({
      path: `/bounties/${id}`,
      status: 404,
      title: 'Bounty not found · Lean Directory',
      desc: 'This bounty is not published.',
      h1: up ? `${b.id} is opening next` : 'No such bounty',
      lede: up
        ? `${esc(b.title)} (${esc(b.listing)}). Its statement and reward are published when it opens. ${link(`/bounties#${b.id}`, 'See it on the bounties page')}.`
        : `There is no published bounty <code>${esc(String(id).slice(0, 64))}</code>. ${link('/bounties', 'See the open bounties')}.`,
      json: '/v1/bounties',
      nav: '<a class="nav-link" href="/bounties">Bounties</a>',
      body: '',
    });
  }
  const f = await bountyFacts(b);
  const brief = `/bounties/${b.id}.md`;
  const status = {
    open: `Open since ${esc(b.opened)}. The first proof to pass the check wins; opening a pull request early reserves nothing.`,
    claimed: `A proof is in review${b.pr ? ` in ${link(b.pr, 'this pull request')}` : ''}. That reserves nothing: until a winner is paid, the first proof to pass the check wins.`,
    paid: `Paid${b.claimed_by ? ` to ${esc(b.claimed_by)}` : ''}. This bounty is closed.`,
    withdrawn: 'Withdrawn. This bounty is closed and pays nothing.',
  }[b.status];
  const facts = [
    ['Repository', link(`${b.repo}/tree/${b.commit}`, `${b.repo.replace(/^https:\/\/github\.com\//, '')}@${b.commit.slice(0, 7)}`)],
    ['Commit', `<span class="mono">${esc(b.commit)}</span>`],
    ['Package folder', `<code>${esc(b.package_dir ?? '.')}</code>`],
    ['Toolchain', b.toolchain ? `<code>${esc(b.toolchain)}</code>` : 'See lean-toolchain in the package folder'],
    ['CI build', b.ci_build_seconds != null ? `${esc(b.ci_build_seconds)} seconds on a GitHub-hosted runner` : 'Not measured yet'],
    ['Heavy dependencies', b.heavy_dependencies ? esc(b.heavy_dependencies.join(', ') || 'None') : 'Not recorded yet'],
    ['Tier', esc(TIER[b.tier] ?? 'Not set')],
    ['Reward', `${esc(reward(b))}${b.reward_buy_tx ? `, held by the fund since ${tx(b.reward_buy_tx)}` : ''}. After payout the fund buys and burns the same amount of $LDR.`],
    ['Listing', link(`/tools/${b.listing}`, b.listing)],
    ['Theorem', `<code>${esc(f.theorem ?? '')}</code>`],
    ...(b.prs?.length ? [['Pull requests in progress', b.prs.map((u, i) => link(u, `Pull request ${i + 1}`)).join(', ')]] : []),
    ...(isOpen(b) && BETA ? [['Batch', 'Beta batch: worked first by the approved beta cohort']] : []),
  ];
  const paidRows = [
    b.claimed_by && ['Solver', esc(b.claimed_by)],
    b.pr && ['Pull request', link(b.pr, b.pr.replace(/^https:\/\/github\.com\//, ''))],
    b.receipt && ['Receipt', receiptCell(b.receipt)],
    b.paid_tx && ['Payout', tx(b.paid_tx)],
    ...(b.buy_txs ?? []).map((s) => ['Buy', tx(s)]),
    b.burn_tx && ['Burn', tx(b.burn_tx)],
  ].filter(Boolean);
  return page({
    path: `/bounties/${b.id}`,
    title: `${b.title} · Bounty ${b.id} · Lean Directory`,
    desc: `Proof bounty ${b.id} on ${b.listing}: ${b.title}.`,
    h1: b.title,
    small: true,
    lede: `Bounty ${esc(b.id)} on ${link(`/tools/${b.listing}`, b.listing)}. ${status}`,
    json: `/v1/bounties/${b.id}`,
    md: brief,
    nav: '<a class="nav-link" href="/bounties">Bounties</a>\n    <a class="nav-link" href="/fund">Fund</a>',
    body: `<section class="sec" aria-labelledby="facts-h">
    <h2 class="sec-h" id="facts-h">Facts</h2>
    <ul class="tp-facts">
      ${facts.map(([k, v]) => row(esc(k), v)).join('\n      ')}
    </ul>
  </section>
  <section class="sec" aria-labelledby="stmt-h">
    <h2 class="sec-h" id="stmt-h">Statement</h2>
    <p class="tp-note">Prove exactly this. Keep the theorem name, binders and hypotheses as they are.</p>
    <div class="code bt-code">
      <div class="code-head">
        <p class="code-req mono">Proof.lean</p>
        <button class="btn-code" type="button" data-copy="statement" hidden>${COPY_IC}<span>Copy statement</span></button>
      </div>
      <pre class="code-body" id="statement" tabindex="0" aria-label="Lean statement">${esc(b.statement)}</pre>
      <div class="code-foot">
        <p>The agent brief has the setup commands, the axiom check and the pull request body.</p>
        <a href="${esc(brief)}">Agent brief</a>
        <button class="btn-code" type="button" data-copy-url="${esc(brief)}" hidden>${COPY_IC}<span>Copy agent brief</span></button>
      </div>
    </div>
    <p class="sr" id="copy-status" role="status" aria-live="polite"></p>
  </section>
  <section class="sec" aria-labelledby="why-h">
    <h2 class="sec-h" id="why-h">Why it matters</h2>
    <p class="tp-note">${esc(b.why)}</p>${b.hints?.length ? `
    <h3 class="bt-h3">Related definitions and lemmas</h3>
    <p class="tp-note">At the pinned commit. They are pointers, not a proof plan.</p>
    <ul class="tp-note bt-hints">${b.hints.map((h) => `<li>${link(`${b.repo}/blob/${b.commit}/${h.file}#L${h.line}`, `${h.file}:${h.line}`)} <code>${esc(h.name)}</code>: ${esc(h.note)}</li>`).join('')}</ul>` : ''}
  </section>
  ${isOpen(b) ? `<section class="sec" aria-labelledby="claim-h">
    <h2 class="sec-h" id="claim-h">How to claim</h2>
    ${claimSteps(b.id, b.title)}
    <p class="tp-note">Check it first: <code>npx lean-solana bounty check ${esc(b.id)}</code>, or by hand with <code>lake env lean Proof.lean</code> and <code>#print axioms ${esc(f.theorem ?? '')}</code> in a scratch copy of the file (never in Proof.lean: the check rejects <code>#print</code>). ${inline(CLI_PROBE)}</p>${BETA ? `
    <p class="tp-note">${esc(BETA)}</p>` : ''}
    <p class="tp-note">The full rules are in the ${link('/fund#policy-h', 'fund policy')}.</p>
  </section>` : `<section class="sec" aria-labelledby="paid-h">
    <h2 class="sec-h" id="paid-h">${b.status === 'paid' ? 'Payout' : 'Withdrawn'}</h2>
    ${paidRows.length ? `<ul class="tp-facts">${paidRows.map(([k, v]) => row(esc(k), v)).join('')}</ul>` : '<p class="tp-note">None.</p>'}
  </section>`}
  <script src="/bounties.js" defer></script>`,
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
