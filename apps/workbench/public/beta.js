// /bounties beta form: sends the answers as JSON to /v1/beta/apply and shows the server's reply.
const form = document.getElementById('beta-form');
const status = document.getElementById('beta-status');
form?.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!form.reportValidity()) return;
  const f = new FormData(form);
  const body = Object.fromEntries([...f.entries()].filter(([k]) => k !== 'commit'));
  body.commit = f.get('commit') === 'on';
  const button = form.querySelector('button');
  button.disabled = true;
  status.textContent = 'Sending…';
  try {
    const res = await fetch('/v1/beta/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => ({}));
    status.textContent = out.message || out.error || 'Something went wrong. Try again in a minute.';
    if (out.ok) form.querySelectorAll('input, select, textarea, button').forEach((el) => { el.disabled = true; });
    else button.disabled = false;
  } catch {
    status.textContent = 'Could not reach lean.directory. Try again in a minute.';
    button.disabled = false;
  }
});
