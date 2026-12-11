// Remote access admin: experiments (each Pi, its address and Access application), applications, and who each Pi lets in.
// Behind Cloudflare Access via ../_middleware.ts; changes go through /api/admin/remote, which has its own Access check.
import { accessApiReady } from '../../../src/remote/access';
import qrcode from 'qrcode-generator';
import { type ApplicationRow, type ClassCodeRow, codeIsLive, deleteFrom, type ExperimentRow, hostnameWarning, letsPeopleIn, parseList, sameList } from '../../../src/remote/core';
import { type Env, wantedList } from '../../../src/remote/server';
import { siteUrl } from '../../../eventsandeye/src/env';
import { escapeHtml as esc } from '../../../eventsandeye/src/util';

/** The sign-up link carrying a class code: the short amy.bo address on the live site. */
export const codeLink = (env: Env, code: string) => (siteUrl(env) === 'https://amybo.org' ? `https://amy.bo/remote?${code}` : `${siteUrl(env)}/remote/?${code}`);

function qrSvg(text: string): string {
	const q = qrcode(0, 'M');
	q.addData(text);
	q.make();
	return q.createSvgTag({ cellSize: 6, margin: 12, scalable: true });
}

const STATUS_LABEL: Record<string, string> = { unconfirmed: 'Email not confirmed', pending: 'Waiting for you', approved: 'Assigned', rejected: 'Rejected' };

export const onRequestGet: PagesFunction<Env> = async ({ env }) => {
	const [expsR, appsR, recR, codesR] = await env.DB.batch([
		env.DB.prepare('SELECT * FROM remote_experiments ORDER BY status = \'closed\', name'),
		env.DB.prepare(`SELECT * FROM remote_applications ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 WHEN 'unconfirmed' THEN 2 ELSE 3 END, created_at DESC`),
		env.DB.prepare('SELECT * FROM remote_experiment_records ORDER BY ended_at DESC'),
		env.DB.prepare('SELECT * FROM remote_class_codes ORDER BY created_at DESC'),
	]);
	const codes = codesR.results as unknown as ClassCodeRow[];
	const syncStates: { name: string; inSync: boolean }[] = [];
	const records = recR.results as unknown as { experiment_id: number; ended_at: string; ended_by: string; applications: number; assigned: number; rejected: number; unconfirmed: number }[];
	const exps = expsR.results as unknown as ExperimentRow[];
	const apps = appsR.results as unknown as ApplicationRow[];
	const byId = new Map(exps.map((e) => [e.id, e]));
	const api = accessApiReady(env);

	const options = (selected: number | null) => exps.filter((e) => e.status !== 'closed' || e.id === selected).map((e) => `<option value="${e.id}"${e.id === selected ? ' selected' : ''}>${esc(e.name)}</option>`).join('');

	const expBlocks = await Promise.all(exps.map(async (e) => {
		const want = await wantedList(env, e);
		const have = parseList(e.synced_emails);
		const inSync = !!have && sameList(have, want);
		syncStates.push({ name: e.name, inSync });
		const mine = codes.filter((c) => c.experiment_id === e.id);
		const live = mine.find((c) => codeIsLive(c)) ?? null;
		const link = live ? codeLink(env, live.code) : '';
		const members = apps.filter((a) => a.via_code && mine.some((c) => c.code === a.via_code));
		const memberRows = members.map((a) => `<tr><td data-l="Public name"><b>${esc(a.public_name ?? a.name)}</b></td><td data-l="Email">${esc(a.email)}</td><td data-l="Signed up"><small>${esc(a.created_at.slice(0, 16).replace('T', ' '))} UTC · code ${esc(a.via_code ?? '')}</small></td><td data-l="Supervisor"><small>${a.supervisor_consent_at ? 'shares' : 'not shared'}</small></td><td>${a.status === 'approved' ? `<button data-act="application.reject" data-id="${esc(a.id)}">Remove</button>` : '<small>removed</small>'}</td></tr>`).join('');
		const codeBlock = `<div class="code"><h4>Class code</h4>
${live
	? `<div class="codeshow"><div class="qr">${qrSvg(link)}</div><div><p><b class="big">${esc(live.code)}</b><br>Works until the end of ${esc(live.expires_on)}${letsPeopleIn(e) ? '' : ' <span class="bad">but the experiment is not open, so nobody can sign up yet: set Status to open</span>'}.</p><p><input readonly class="link" value="${esc(link)}" aria-label="Sign-up link"> <button type="button" data-copy="${esc(link)}">Copy link</button></p><p>${members.filter((a) => a.via_code === live.code && a.status === 'approved').length} signed up with it. <button class="danger" data-act="code.revoke" data-code="${esc(live.code)}">Revoke</button></p><p>Sharing with the course supervisor: the box is <b>${live.require_supervisor ? 'required' : 'optional'}</b> to sign up with this code. <button type="button" data-act="code.supervisor" data-code="${esc(live.code)}" data-required="${live.require_supervisor ? '0' : '1'}">Make it ${live.require_supervisor ? 'optional' : 'required'}</button><br><a href="/admin/remote/activity/?csv=supervisor&amp;experiment=${e.id}" download>Export for the supervisor (CSV)</a>: only the ${apps.filter((a) => a.experiment_id === e.id && a.status === 'approved' && a.supervisor_consent_at).length} who agreed to share.</p></div></div>`
	: '<p class="help">No live code. Anyone opening the link with a live code signs up at once, with no approval by you: put it (or its QR code) on the lecture screen.</p>'}
<form class="grid newcode" data-code-exp="${e.id}"${live ? ' data-replace="1"' : ''}><label>Works until (last day)<input type="date" name="expires_on" value="${esc(live?.expires_on ?? e.ends_on ?? '')}" required></label><label class="tick"><input type="checkbox" name="require_supervisor"${!live || live.require_supervisor ? ' checked' : ''}> Require the supervisor-sharing box</label><button>${live ? 'Replace with a new code' : 'Create a class code'}</button></form>
${members.length ? `<div style="overflow-x:auto"><table class="cards"><thead><tr><th>Public name</th><th>Email</th><th>Signed up</th><th>Supervisor</th><th></th></tr></thead><tbody>${memberRows}</tbody></table></div>` : ''}</div>`;
		const waiting = apps.filter((a) => a.experiment_id === e.id && a.status === 'approved' && !a.access_emailed_at).length;
		const assigned = apps.filter((a) => a.experiment_id === e.id && a.status === 'approved').length;
		const warn = hostnameWarning(e.hostname);
		const auto = api && e.access_app_id;
		const state = inSync
			? `<span class="ok">Access policy up to date</span>${e.synced_at ? ` (${esc(e.synced_at.slice(0, 16).replace('T', ' '))} UTC)` : ''}`
			: `<span class="bad">Access policy needs updating</span>`;
		const how = auto
			? `<button data-act="experiment.sync" data-id="${e.id}">Sync now</button>`
			: `<p class="help">${api ? 'Add the Access application id above to sync automatically.' : 'Automatic sync is off (no CF_ACCESS_API_TOKEN / CF_ACCOUNT_ID).'} In Cloudflare: Zero Trust → Access → Applications → <b>${esc(e.name)}</b> → Policies → <b>AMYBO remote</b> → Include → Emails: replace the list with the one below, Save, then click the button.</p><button data-act="experiment.mark_synced" data-id="${e.id}">I've pasted it</button>`;
		return `<section class="exp">
<h3>${esc(e.name)} <small>${esc(e.status)}${letsPeopleIn(e) ? ', letting people in' : ''}</small></h3>
<form class="grid" data-exp="${e.id}">
<label>Name<input name="name" value="${esc(e.name)}" required maxlength="80"></label>
<label>Pi address (host name)<input name="hostname" value="${esc(e.hostname)}" required></label>
<label>Status<select name="status">${['planned', 'open', 'closed'].map((s) => `<option${s === e.status ? ' selected' : ''}>${s}</option>`).join('')}</select></label>
<label>Last day of the course<input type="date" name="ends_on" value="${esc(e.ends_on ?? '')}"></label>
<label>Access application id<input name="access_app_id" value="${esc(e.access_app_id ?? '')}" placeholder="from the application's Overview"></label>
<label class="tick"><input type="checkbox" name="offered"${e.offered ? ' checked' : ''}> Offer on the form</label>
<button>Save</button>
</form>
${warn ? `<p class="bad">${esc(warn)}</p>` : ''}
${e.ends_on ? '' : '<p class="help">Set the last day of the course: after it only the admins are let in; the sign-ups are deleted the day after, and the record of who changed what 30 days after.</p>'}
<p>Open <a href="https://${esc(e.hostname)}/">https://${esc(e.hostname)}/</a>. ${assigned} assigned. ${state}.${e.sync_error ? ` <span class="bad">Last sync failed: ${esc(e.sync_error)}</span>` : ''}</p>
<label>Allowed emails (the admins always, plus the assigned people while the experiment is open)<textarea readonly rows="2">${esc(want.join(', '))}</textarea></label>
${how}
${codeBlock}
${waiting ? ` <button data-act="experiment.email_links" data-id="${e.id}">Email access links (${waiting} waiting)</button>` : ''}
<p><button class="danger" data-act="experiment.end" data-id="${e.id}" data-name="${esc(e.name)}">End experiment</button> <span class="help">Deletes every application and email address for it, takes them off the Access policy, signs them out and removes them from Cloudflare's user list. Only anonymous counts are kept. Happens by itself the day after the last day.</span></p>
${records.filter((r) => r.experiment_id === e.id).map((r) => `<p class="help">Ended ${esc(r.ended_at.slice(0, 10))} (${r.ended_by === 'automatic' ? 'automatically' : 'by an admin'}): ${r.applications} application(s), ${r.assigned} assigned, ${r.rejected} rejected, ${r.unconfirmed} unconfirmed. Nothing else is kept.</p>`).join('')}
</section>`;
	}));

	const rows = apps.map((a) => {
		const exp = a.experiment_id ? byId.get(a.experiment_id) ?? null : null;
		const wish = a.wish_experiment_id ? byId.get(a.wish_experiment_id)?.name ?? '' : '';
		const wishText = [wish, a.wish_text].filter(Boolean).join(': ');
		const course = exp ?? (a.wish_experiment_id ? byId.get(a.wish_experiment_id) ?? null : null);
		const actions = a.status === 'unconfirmed'
			? `<button data-act="application.delete" data-id="${esc(a.id)}">Delete</button>`
			: `<select data-for="${esc(a.id)}">${options(a.experiment_id ?? a.wish_experiment_id)}</select> <button data-act="application.assign" data-id="${esc(a.id)}">${a.status === 'approved' ? 'Move' : 'Assign'}</button>${a.status === 'approved' ? ` <button data-act="application.unassign" data-id="${esc(a.id)}">Unassign</button>` : ''}${a.status !== 'rejected' ? ` <button data-act="application.reject" data-id="${esc(a.id)}">Reject</button>` : ''} <button data-act="application.delete" data-id="${esc(a.id)}">Delete</button>`;
		return `<tr><td><b>${esc(a.public_name ?? a.name)}</b><br>${esc(a.email)}${a.institution ? `<br><small>${esc(a.institution)}</small>` : ''}</td><td>${esc(wishText)}${a.via_code ? `<br><small>class code ${esc(a.via_code)}</small>` : ''}</td><td class="why">${esc(a.reason)}</td><td>${esc(STATUS_LABEL[a.status] ?? a.status)}${exp ? `<br><b>${esc(exp.name)}</b>${a.access_emailed_at ? '<br><small>link emailed</small>' : ''}` : ''}</td><td><small>applied ${esc(a.created_at.slice(0, 10))}<br>deleted ${esc(deleteFrom(a, course, !!(a.experiment_id || a.wish_experiment_id)))}</small></td><td>${actions}</td></tr>`;
	}).join('');

	const behind = syncStates.filter((x) => !x.inSync).map((x) => x.name);
	const SYNC_CLASS = behind.length ? 'bad' : 'ok';
	const SYNC_TEXT = !syncStates.length ? 'No experiments yet.' : behind.length ? `Access policy NOT in sync for: ${esc(behind.join(', '))}. Press Sync now under it${api ? '' : ' (automatic sync is off)'}.` : 'Access policy in sync: Cloudflare lets in exactly the people listed here.';
	const body = `<!doctype html><html lang="en-GB"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Remote access</title>
<style>body{font:15px/1.45 system-ui,sans-serif;max-width:72rem;margin:2rem auto;padding:0 1rem;color:#14210f}table{border-collapse:collapse;width:100%;margin:.5rem 0 1.5rem}th,td{padding:.45rem .5rem;border-bottom:1px solid #dde5d8;text-align:left;vertical-align:top}th{font-size:.8rem;color:#4b5d44}td.why{max-width:22rem;white-space:pre-wrap}a{color:#175a00}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(12rem,1fr));gap:.6rem;align-items:end}label{display:grid;gap:.2rem;font-size:.85rem}label.tick{display:flex;gap:.4rem;align-items:center}input,select,button,textarea{font:inherit;padding:.4rem .6rem;border:1px solid #c9d6c0;border-radius:8px}textarea{width:100%;box-sizing:border-box}button{background:#175a00;color:#fff;border-color:#175a00;cursor:pointer}td button{background:#fff;color:#175a00;padding:.2rem .5rem}.exp{padding:1rem;border:1px solid #dde5d8;border-radius:12px;margin:1rem 0}.exp h3{margin-top:0}.exp h3 small{font-weight:normal;color:#4b5d44}.ok{color:#175a00;font-weight:600}.bad{color:#b3261e;font-weight:600}.help{color:#4b5d44;font-size:.9rem}.code{border-top:1px solid #dde5d8;margin-top:1rem;padding-top:.2rem}.codeshow{display:flex;gap:1rem;flex-wrap:wrap;align-items:flex-start}.qr{width:11rem;max-width:45vw}.qr svg{width:100%;height:auto;display:block}.big{font:700 1.8rem/1.2 ui-monospace,Menlo,monospace;letter-spacing:.12em}input.link{width:19rem;max-width:100%;box-sizing:border-box}.newcode{max-width:30rem;margin:.6rem 0}button.danger{background:#b3261e;border-color:#b3261e}#msg pre{white-space:pre-wrap;font:inherit;font-weight:normal;color:#14210f}#msg{min-height:1.4em;color:#175a00;font-weight:600;position:sticky;top:0;background:#fff;padding:.3rem 0}</style>
<h1>Remote access</h1>
<p id="sync" class="${SYNC_CLASS}">${SYNC_TEXT}</p>
<p class="help">With a <b>class code</b> (under each experiment), people who open its link at <a href="/remote/?form">amy.bo/remote</a> sign up at once: email, public name, one tick. Without a code they apply, confirm their email and wait for you. Assign them to an experiment: its Pi's Cloudflare Access policy then lets them in (they sign in with a one-time code Cloudflare emails them), and they get an email with the link. Unassign, reject or delete someone to take them off straight away. ${api ? 'Automatic sync with Cloudflare Access is <b>on</b>.' : 'Automatic sync with Cloudflare Access is <b>off</b>: each experiment shows the list to paste into its policy.'}</p>
<p><a href="/admin/remote/activity/">Who signed in, and what they changed →</a></p>
<p id="msg" role="status"></p>
<h2>Applications</h2>
<div style="overflow-x:auto"><table><thead><tr><th>Public name, email</th><th>Asked for</th><th>Why</th><th>Status</th><th>Dates</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="6">No applications yet.</td></tr>'}</tbody></table></div>
<h2>Experiments</h2>
${expBlocks.join('')}
<section class="exp"><h3>New experiment</h3>
<form class="grid" data-exp="">
<label>Name<input name="name" required maxlength="80"></label>
<label>Pi address (host name)<input name="hostname" required placeholder="remote-name.amybo.org"></label>
<label>Status<select name="status"><option>planned</option><option>open</option><option>closed</option></select></label>
<label>Last day of the course<input type="date" name="ends_on"></label>
<label>Access application id<input name="access_app_id"></label>
<label class="tick"><input type="checkbox" name="offered" checked> Offer on the form</label>
<button>Add</button>
</form></section>
<script>
const msg=document.getElementById('msg');
const post=(body)=>fetch('/api/admin/remote',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}).then(async r=>{const j=await r.json().catch(()=>({}));if(!r.ok||j.ok===false)throw new Error(j.error||r.statusText);return j;});
const report=(j)=>{const a=j.access;let t='Saved.';if(a){t+=a.mode==='api'?(a.inSync?' Access policy updated.':' Access policy NOT updated: '+a.error):' Paste the new list into the Access policy, then click “I’ve pasted it”.';if(a.others&&a.others.length)t+=' Note: the policy also has rules ('+a.others.join(', ')+') that let other people in.';}if(j.emailed)t+=' Access link emailed.';if(j.sent!==undefined)t='Emailed '+j.sent+' access link'+(j.sent===1?'':'s')+'.';return t;};
const ended=(j)=>{const c=j.counts;let t='Ended. Deleted '+(c.applications+c.unconfirmed)+' application(s); kept only the counts. '+(j.sessionsRevoked?'Everyone was signed out of the Pi. ':'');t+=j.steps.length?'Still to do by hand in Cloudflare:\\n• '+j.steps.join('\\n• '):'Nothing left to do in Cloudflare.';if(j.removeByHand.length)t+='\\nAddresses to remove (shown only now; they are no longer stored here):\\n'+j.removeByHand.join('\\n');return t;};
const go=(body,confirmText)=>{if(confirmText&&!confirm(confirmText))return;msg.textContent='Working…';post(body).then(j=>{if(body.action==='experiment.end'){const pre=document.createElement('pre');pre.textContent=ended(j);msg.replaceChildren(pre);return;}msg.textContent=report(j);setTimeout(()=>location.reload(),2500)}).catch(e=>msg.textContent=e.message)};
document.querySelectorAll('form[data-exp]').forEach(f=>f.addEventListener('submit',e=>{e.preventDefault();const d=Object.fromEntries(new FormData(f));go({action:'experiment.save',id:f.dataset.exp?Number(f.dataset.exp):undefined,name:d.name,hostname:d.hostname,status:d.status,ends_on:d.ends_on,access_app_id:d.access_app_id,offered:d.offered==='on'})}));
const ask={'application.delete':'Delete this application? It cannot be undone.','application.reject':'Take this person off? They are signed out, and cannot sign up again with this email address. (No email is sent.)','code.revoke':'Revoke this code? Nobody else can sign up with it. People who already signed up keep their access.'};
document.querySelectorAll('form[data-code-exp]').forEach(f=>f.addEventListener('submit',e=>{e.preventDefault();go({action:'code.create',id:Number(f.dataset.codeExp),expires_on:new FormData(f).get('expires_on'),require_supervisor:new FormData(f).get('require_supervisor')==='on'},f.dataset.replace?'Replace the code? The current one stops working at once. People who already signed up keep their access.':'')}));
document.querySelectorAll('button[data-copy]').forEach(b=>b.addEventListener('click',()=>{navigator.clipboard.writeText(b.dataset.copy).then(()=>{b.textContent='Copied'},()=>{msg.textContent='Could not copy: select the link and copy it.'})}));
document.querySelectorAll('button[data-act]').forEach(b=>b.addEventListener('click',()=>{const act=b.dataset.act;const body={action:act,id:act.startsWith('experiment.')?Number(b.dataset.id):b.dataset.id};if(act==='code.revoke')body.code=b.dataset.code;if(act==='code.supervisor'){body.code=b.dataset.code;body.required=b.dataset.required==='1';}if(act==='experiment.end'){if(!confirm('End “'+b.dataset.name+'” now? This deletes every application and email address for it, takes them off the Access policy, signs them out and removes them from Cloudflare. Only anonymous counts are kept. It cannot be undone.'))return;body.confirm=true;go(body);return;}if(act==='application.assign'){const s=document.querySelector('select[data-for="'+b.dataset.id+'"]');if(!s||!s.value){msg.textContent='Add an experiment first.';return;}body.experiment_id=Number(s.value);}go(body,ask[act])}));
</script></html>`;
	return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
};
