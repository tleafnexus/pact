'use strict';
// Notifications and email tests (RM-01). Email goes to a fake transport that records each message.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pact-notify-'));
const { app, migrate } = require('../server/index.js');
const { db } = require('../server/db.js');
const N = require('../server/notify.js');
let server, base;
const sent = [];
before(async () => { await migrate(); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; N.setTestTransport({ sendMail: async m => { sent.push(m); return {}; } }); });
after(async () => { server.closeAllConnections(); server.close(); await db.destroy(); });

function client() {
  let cookie = '';
  return async (method, url, body) => {
    const r = await fetch(base + url, { method, headers: { 'X-PACT': '1', cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, body: ct.includes('json') ? await r.json() : await r.text() };
  };
}
const wait = () => new Promise(r => setTimeout(r, 120));
const mailTo = addr => sent.filter(m => [].concat(m.to).includes(addr));
const bell = async c => (await c('GET', '/api/notifications')).body;
const content = () => ({ meta: {}, refs: [], secs: [{ id: 's1', title: 'One', subs: [
  { id: 'u1', title: 'Open', by: '', date: '', blocks: [{ id: 'b1', type: 'p', text: 'Secret wording that must not be emailed', items: [] }] },
  { id: 'u2', title: 'Dept', restricted: true, by: '', date: '', blocks: [{ id: 'b2', type: 'p', text: 'x', items: [] }] }] }] });

const A = client(), E = client(), V = client(), O = client();
let deptId, otherDept, docId, ids = {};

test('setup, mail settings and people', async () => {
  await A('POST', '/api/setup', { username: 'admin', name: 'Ada Admin', password: 'longenough1', deptCode: 'HR', deptName: 'Human Resources', sample: { title: 'Leave Policy', content: content() } });
  deptId = (await A('GET', '/api/me')).body.depts[0].id;
  docId = (await A('GET', '/api/docs')).body[0].id;
  otherDept = (await A('POST', '/api/admin/depts', { code: 'PW', name: 'Public Works' })).body.id;
  // only site admins see the mail settings, and the password never comes back
  assert.equal((await A('PUT', '/api/admin/mail', { enabled: true, host: 'smtp.example.org', port: 2525, security: 'starttls', user: 'pact', pass: 'secret-pass', from: 'PACT <pact@example.org>', site_url: 'https://pact.example.org/' })).status, 200);
  const m = (await A('GET', '/api/admin/mail')).body;
  assert.equal(m.has_pass, true); assert.equal(m.pass, undefined); assert.equal(m.site_url, 'https://pact.example.org');
  assert.equal((await A('PUT', '/api/admin/mail', { ...m, enabled: true })).status, 200);
  assert.equal((await N.mailSettings()).pass, 'secret-pass', 'saving without a password keeps the stored one');
  await A('PUT', '/api/me/notify', { email: 'ada@county.gov' });
  for (const [u, n, e] of [['ed', 'Ed Editor', 'ed@county.gov'], ['vi', 'Vi Viewer', 'vi@county.gov'], ['ollie', 'Ollie Other', 'ollie@county.gov']]) {
    ids[u] = (await A('POST', '/api/admin/users', { username: u, name: n, password: 'password123', email: e })).body.id;
  }
  await A('PUT', `/api/admin/depts/${deptId}/members/${ids.ed}`, { role: 'editor' });
  await A('PUT', `/api/admin/depts/${deptId}/members/${ids.vi}`, { role: 'viewer' });
  await A('PUT', `/api/admin/depts/${otherDept}/members/${ids.ollie}`, { role: 'viewer' });
  for (const [c, u] of [[E, 'ed'], [V, 'vi'], [O, 'ollie']]) {
    await c('POST', '/api/login', { username: u, password: 'password123' });
    await c('POST', '/api/me/password', { current: 'password123', password: 'password1234' });
  }
  assert.equal((await V('GET', '/api/admin/mail')).status, 403);
  // a role change is a notice
  const vb = await bell(V);
  assert.ok(vb.items.some(n => n.kind === 'role.changed' && /Your role in HR is now viewer/.test(n.title)));
});

test('drafts: sent for approval, sent back, published to followers; emails carry no document text', async () => {
  sent.length = 0;
  await V('PUT', `/api/docs/${docId}/follow`, { follow: false });
  assert.equal((await O('PUT', `/api/docs/${docId}/follow`, { follow: true })).status, 404, 'can’t follow what you can’t read');
  await E('POST', `/api/docs/${docId}/submit`, { note: 'Please look at 1.1' });
  await wait();
  const ab = await bell(A);
  const n = ab.items.find(x => x.kind === 'draft.submitted');
  assert.ok(n && /Ed Editor sent “Leave Policy” for approval/.test(n.title) && n.body === 'Please look at 1.1' && n.link === `#doc-${docId}`);
  const m = mailTo('ada@county.gov').find(x => /for approval/.test(x.subject));
  assert.ok(m, 'approver emailed');
  assert.ok(m.text.includes(`https://pact.example.org/#doc-${docId}`));
  assert.ok(!m.text.includes('Please look at 1.1') && !m.text.includes('Secret wording'), 'notes and document text stay out of email');
  await A('POST', `/api/docs/${docId}/return`, { note: 'Fix the dates' });
  assert.ok((await bell(E)).items.some(x => x.kind === 'draft.returned'));
  // the editor's own action doesn't notify the editor
  assert.ok(!(await bell(E)).items.some(x => x.kind === 'draft.submitted'));
  // viewers follow; the published version notifies them
  const d = (await A('GET', `/api/docs/${docId}`)).body;
  await A('PUT', `/api/docs/${docId}/draft`, { content: d.content, rev: d.rev });
  assert.equal((await V('PUT', `/api/docs/${docId}/follow`, { follow: true })).status, 404, 'nothing published to read yet');
  await A('POST', `/api/docs/${docId}/publish`, { approve_rest: true });
  assert.equal((await V('PUT', `/api/docs/${docId}/follow`, { follow: true })).body.following, true);
  assert.equal((await V('GET', `/api/docs/${docId}`)).body.following, true);
  const d2 = (await A('GET', `/api/docs/${docId}`)).body;
  d2.content.secs[0].subs[0].blocks[0].text = 'Wording that changed';
  await A('PUT', `/api/docs/${docId}/draft`, { content: d2.content, rev: d2.rev });
  await A('POST', `/api/docs/${docId}/publish`, { approve_rest: true });
  const vn = (await bell(V)).items.find(x => x.kind === 'doc.published');
  assert.ok(vn && /Edition 1, Change 1 of “Leave Policy” was published/.test(vn.title));
  // a new memo goes to followers
  await E('PUT', `/api/docs/${docId}/memos/mm1`, { data: { no: 'Memo 2026-04', title: 'Holiday', targets: ['b1'] } });
  assert.ok((await bell(V)).items.some(x => x.kind === 'memo.added' && /Memo 2026-04 was added/.test(x.title)));
});

test('choices: in PACT only, off, daily email; mark read', async () => {
  sent.length = 0;
  const p = (await V('GET', '/api/me/notify')).body;
  assert.equal(p.cats.find(c => c.id === 'account').fixed, true);
  await V('PUT', '/api/me/notify', { modes: { following: 'app', access: 'off', account: 'off' } });
  const q = (await V('GET', '/api/me/notify')).body;
  assert.equal(q.cats.find(c => c.id === 'following').mode, 'app');
  assert.equal(q.cats.find(c => c.id === 'account').mode, 'email', 'account notices can’t be turned off');
  const before = (await bell(V)).items.filter(x => x.kind === 'role.changed').length;
  await E('PUT', `/api/docs/${docId}/memos/mm2`, { data: { no: 'Memo 2026-05', title: 'x', targets: [] } });
  await A('PUT', `/api/admin/depts/${deptId}/members/${ids.vi}`, { role: 'viewer' });
  await wait();
  const vb = await bell(V);
  assert.ok(vb.items.some(x => /Memo 2026-05/.test(x.title)), 'in the bell');
  assert.equal(mailTo('vi@county.gov').length, 0, 'but not emailed');
  assert.equal(vb.items.filter(x => x.kind === 'role.changed').length, before, 'off: not even in the bell');
  // daily email
  await V('PUT', '/api/me/notify', { modes: { following: 'email' }, digest: true });
  await E('PUT', `/api/docs/${docId}/memos/mm3`, { data: { no: 'Memo 2026-06', title: 'x', targets: [] } });
  await E('PUT', `/api/docs/${docId}/memos/mm4`, { data: { no: 'Memo 2026-07', title: 'x', targets: [] } });
  await wait();
  assert.equal(mailTo('vi@county.gov').length, 0);
  const early = new Date(); early.setHours(3);
  await N.sendDigests(early);
  assert.equal(mailTo('vi@county.gov').length, 0, 'not before 7 in the morning');
  const later = new Date(); later.setHours(9);
  await N.sendDigests(later);
  const dg = mailTo('vi@county.gov');
  assert.equal(dg.length, 1); assert.match(dg[0].subject, /2 new notices/); assert.match(dg[0].text, /Memo 2026-06[\s\S]*Memo 2026-07/);
  await N.sendDigests(later);
  assert.equal(mailTo('vi@county.gov').length, 1, 'sent once');
  // mark read
  assert.ok((await V('GET', '/api/notifications?count=1')).body.unread > 0);
  await V('POST', '/api/notifications/read', { all: true });
  assert.equal((await V('GET', '/api/notifications?count=1')).body.unread, 0);
  await V('PUT', '/api/me/notify', { digest: false });
});

test('personal copy: only for chosen kinds, security notices to every address, site can turn it off', async () => {
  sent.length = 0;
  await V('PUT', '/api/me/notify', { personal_email: 'vi.home@gmail.com', personal: ['following'] });
  await wait();
  const sec = sent.filter(m => /email addresses on your PACT account were changed/.test(m.subject));
  assert.ok(sec.some(m => [].concat(m.to).includes('vi.home@gmail.com') && [].concat(m.to).includes('vi@county.gov')));
  sent.length = 0;
  await E('PUT', `/api/docs/${docId}/memos/mm5`, { data: { no: 'Memo 2026-08', title: 'x', targets: [] } });
  await A('PUT', `/api/admin/depts/${deptId}/members/${ids.vi}`, { role: 'viewer' });
  await wait();
  assert.ok(mailTo('vi.home@gmail.com').some(m => /Memo 2026-08/.test(m.subject)));
  assert.ok(!mailTo('vi.home@gmail.com').some(m => /role/.test(m.subject)), 'access notices weren’t chosen for the personal address');
  // site admins turn the feature off
  const m = (await A('GET', '/api/admin/mail')).body;
  await A('PUT', '/api/admin/mail', { ...m, allow_personal: false });
  assert.equal((await V('GET', '/api/me/notify')).body.personal_email, undefined);
  sent.length = 0;
  await E('PUT', `/api/docs/${docId}/memos/mm6`, { data: { no: 'Memo 2026-09', title: 'x', targets: [] } });
  await wait();
  assert.equal(mailTo('vi.home@gmail.com').length, 0);
  assert.equal(mailTo('vi@county.gov').length, 1);
  await A('PUT', '/api/admin/mail', { ...m, allow_personal: true });
});

test('reviews and suggestions notify the right people', async () => {
  await O('PUT', '/api/me/notify', {});
  const d = (await A('GET', `/api/docs/${docId}`)).body;
  d.content.secs[0].subs[0].blocks[0].text = 'Changed wording';
  await A('PUT', `/api/docs/${docId}/draft`, { content: d.content, rev: d.rev });
  const asg = (await A('POST', `/api/docs/${docId}/assignments`, { reviewer_id: ids.ollie, subs: ['u1'], note: 'Fire side view please' })).body;
  let ob = await bell(O);
  const an = ob.items.find(x => x.kind === 'review.assigned');
  assert.ok(an && /asked you to review 1 subsection of “Leave Policy”/.test(an.title) && an.link === `#doc-${docId}-report` && an.body === 'Fire side view please');
  await A('PUT', `/api/assignments/${asg.id}`, { due_on: '2099-01-01' });
  assert.ok((await bell(O)).items.some(x => x.kind === 'review.changed' && /due date is now 2099-01-01/.test(x.title)));
  await O('PUT', `/api/assignments/${asg.id}`, { submit: true, report: { summary: 'ok', notes: { u1: { rating: 'minor', note: 'fine', sugg: [{ block: 'b1', text: 'Better wording', why: 'clearer' }] } } } });
  const rn = (await bell(A)).items.find(x => x.kind === 'review.sent');
  assert.ok(rn && /Ollie Other sent their review report on “Leave Policy” with 1 suggested change/.test(rn.title) && rn.link === `#doc-${docId}-reviews`);
  const rep = (await A('GET', `/api/docs/${docId}/assignments`)).body[0].report;
  const sid = rep.notes.u1.sugg[0].id;
  await A('POST', `/api/assignments/${asg.id}/suggestions/${sid}`, { action: 'reject', reason: 'Keeps the legal wording' });
  const sn = (await bell(O)).items.find(x => x.kind === 'suggestion.rejected');
  assert.ok(sn && sn.body === 'Reason: Keeps the legal wording');
  await A('DELETE', `/api/assignments/${asg.id}`);
  assert.ok((await bell(O)).items.some(x => x.kind === 'review.withdrawn'));
});

test('access requests notify deciders and the requester', async () => {
  await O('POST', '/api/requests', { dept_id: deptId, reason: 'Union rep' });
  assert.ok((await bell(A)).items.some(x => x.kind === 'access.requested' && x.link === '#admin/people/requests'));
  const r = (await A('GET', '/api/requests')).body[0];
  await A('POST', `/api/requests/${r.id}/decide`, { approve: true, scope: 'published' });
  assert.ok((await bell(O)).items.some(x => x.kind === 'access.approved'));
});

test('scheduled reminders: due soon, overdue, memo review, access ending; each once', async () => {
  const t = require('../server/access').today();
  const ago = d => { const x = new Date(t + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + d); return x.toISOString().slice(0, 10); };
  const asg = (await A('POST', `/api/docs/${docId}/assignments`, { reviewer_id: ids.vi, subs: ['u1'], due_on: ago(1) })).body;
  await db('memos').where({ id: 'mm1' }).update({ data: JSON.stringify({ no: 'Memo 2026-04', review: ago(-1), targets: [] }) });
  await db('grants').update({ expires_on: ago(10) });
  await N.reminders(); await N.reminders();
  const vb = (await bell(V)).items;
  assert.equal(vb.filter(x => x.kind === 'review.due').length, 1);
  assert.equal((await bell(A)).items.filter(x => x.kind === 'memo.review').length, 1);
  assert.equal((await bell(O)).items.filter(x => x.kind === 'access.expiring').length, 1);
  await db('assignments').where({ id: asg.id }).update({ due_on: ago(-1) });
  await N.reminders();
  assert.equal((await bell(V)).items.filter(x => x.kind === 'review.overdue').length, 1);
});

test('welcome email and self-service password reset with one-time links', async () => {
  sent.length = 0;
  assert.equal((await A('POST', '/api/admin/users', { username: 'newbie', name: 'New Person', send_welcome: true })).status, 400, 'needs an email');
  const r = await A('POST', '/api/admin/users', { username: 'newbie', name: 'New Person', email: 'new@county.gov', send_welcome: true });
  assert.equal(r.status, 200); assert.equal(r.body.sent, true);
  const w = mailTo('new@county.gov')[0];
  assert.match(w.text, /Your username is newbie/);
  const token = /#welcome-([\w-]+)/.exec(w.text)[1];
  const P = client();
  assert.equal((await P('GET', `/api/password/token?t=${token}`)).body.purpose, 'welcome');
  assert.equal((await P('POST', '/api/password/reset', { token, password: 'short' })).status, 400);
  assert.equal((await P('POST', '/api/password/reset', { token, password: 'my-own-password' })).status, 200);
  assert.equal((await P('GET', '/api/me')).body.user.username, 'newbie', 'signed in');
  assert.equal((await P('POST', '/api/password/reset', { token, password: 'another-password' })).status, 404, 'works once');
  // forgot password: same answer whether or not the account exists
  sent.length = 0;
  const X = client();
  assert.equal((await X('POST', '/api/password/forgot', { who: 'nobody@nowhere.com' })).status, 200);
  assert.equal((await X('POST', '/api/password/forgot', { who: 'NEW@county.gov' })).status, 200);
  assert.equal(sent.length, 1);
  const rt = /#reset-([\w-]+)/.exec(sent[0].text)[1];
  assert.equal((await X('POST', '/api/password/forgot', { who: 'new@county.gov' })).status, 200);
  assert.equal(sent.length, 1, 'one email a minute');
  assert.equal((await X('POST', '/api/password/reset', { token: rt, password: 'reset-password-1' })).status, 200);
  await wait();
  assert.ok(mailTo('new@county.gov').some(m => /password was reset/.test(m.subject)));
  assert.equal((await client()('POST', '/api/login', { username: 'newbie', password: 'reset-password-1' })).status, 200);
});

test('repeated failed sign-ins and deactivation are account notices', async () => {
  sent.length = 0;
  const X = client();
  for (let i = 0; i < 6; i++) await X('POST', '/api/login', { username: 'vi', password: 'wrong-password' });
  await wait();
  assert.equal((await bell(V)).items.filter(x => x.kind === 'account.failed').length, 1, 'once');
  assert.ok(mailTo('vi@county.gov').some(m => /failed to sign in/.test(m.subject)), 'emailed even though account notices can’t be chosen');
  await A('PUT', `/api/admin/users/${ids.vi}`, { active: false });
  await wait();
  assert.ok(mailTo('vi@county.gov').some(m => /turned off/.test(m.subject)));
});

test('failed sends are retried and then marked failed; test email reports the error', async () => {
  N.setTestTransport({ sendMail: async () => { throw new Error('535 Authentication failed'); } });
  await A('PUT', `/api/admin/depts/${deptId}/members/${ids.ed}`, { role: 'editor' });
  for (let i = 0; i < 5; i++) await N.flushMail();
  const row = await db('notifications').where({ user_id: ids.ed, kind: 'role.changed' }).orderBy('id', 'desc').first();
  assert.equal(row.mailed, 'failed'); assert.equal(row.mail_tries, 4);
  const t = await A('POST', '/api/admin/mail/test', { to: 'ada@county.gov' });
  assert.equal(t.status, 502); assert.match(t.body.error, /535 Authentication failed/);
  assert.match((await A('GET', '/api/admin/mail')).body.last_error.error, /535/);
});
