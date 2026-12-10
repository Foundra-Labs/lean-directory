// /bounties: turns the no-JS :target panels into ARIA tabs (arrow keys, Home, End).
// /bounties/<id>: the Copy statement and Copy agent brief buttons, shown only when this script runs.
const tabs = document.getElementById('bt-tabs');
if (tabs) {
  const list = tabs.querySelector('.bt-tablist');
  const links = [...list.querySelectorAll('.bt-tab')];
  const panels = links.map((a) => document.getElementById(a.hash.slice(1)));
  list.setAttribute('role', 'tablist');
  links.forEach((a, i) => {
    a.setAttribute('role', 'tab');
    a.setAttribute('aria-controls', panels[i].id);
    panels[i].setAttribute('role', 'tabpanel');
    panels[i].tabIndex = 0;
  });
  const select = (i, focus) => {
    links.forEach((a, j) => { a.setAttribute('aria-selected', String(i === j)); a.tabIndex = i === j ? 0 : -1; panels[j].hidden = i !== j; });
    if (focus) links[i].focus();
  };
  // a #open, #next or #paid link, or a row id inside a panel, selects that panel
  const fromHash = () => {
    const el = location.hash.length > 1 && document.getElementById(decodeURIComponent(location.hash.slice(1)));
    return el ? panels.findIndex((p) => p.contains(el)) : -1;
  };
  tabs.dataset.js = '';
  select(Math.max(fromHash(), 0));
  addEventListener('hashchange', () => { const i = fromHash(); if (i >= 0) select(i); });
  const go = (i, focus) => { select(i, focus); history.replaceState(null, '', links[i].hash); };
  list.addEventListener('click', (e) => {
    const i = links.indexOf(e.target.closest('.bt-tab'));
    if (i >= 0) { e.preventDefault(); go(i); }
  });
  list.addEventListener('keydown', (e) => {
    const i = links.indexOf(document.activeElement);
    const k = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: links.length - 1 }[e.key];
    if (i < 0 || k === undefined) return;
    e.preventDefault();
    go((k + links.length) % links.length, true);
  });
}

const copyStatus = document.getElementById('copy-status');
const done = (btn, ok) => {
  const label = btn.querySelector('span');
  label.dataset.text ??= label.textContent;
  label.textContent = ok ? 'Copied' : 'Copy failed';
  if (copyStatus) copyStatus.textContent = ok ? `${label.dataset.text.replace('Copy s', 'S').replace('Copy a', 'A')} copied.` : 'Copy failed. Select the text instead.';
  setTimeout(() => { label.textContent = label.dataset.text; }, 2000);
};
document.querySelectorAll('[data-copy], [data-copy-url]').forEach((btn) => {
  btn.hidden = false;
  btn.addEventListener('click', async () => {
    try {
      if (btn.dataset.copy) await navigator.clipboard.writeText(document.getElementById(btn.dataset.copy).textContent);
      else {
        const text = fetch(btn.dataset.copyUrl).then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.text(); });
        // ClipboardItem with a promise keeps the click's permission across the fetch (Safari needs this)
        if (window.ClipboardItem) await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((t) => new Blob([t], { type: 'text/plain' })) })]);
        else await navigator.clipboard.writeText(await text);
      }
      done(btn, true);
    } catch {
      done(btn, false);
    }
  });
});
