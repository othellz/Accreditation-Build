// Section 13: teams, Team Leads, individual entry, T-shirt rules and quick-clear.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { buildTemplate } from '../server/template.js';
import { SAMPLE_DAYS } from '../server/sampleData.js';

let server, base;

class Client {
  constructor() { this.cookie = ''; }
  async req(method, url, body, form) {
    const headers = {};
    if (this.cookie) headers.cookie = this.cookie;
    let payload = form;
    if (!form && body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(base + url, { method, headers, body: payload });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0];
    const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : null;
    return { status: res.status, data };
  }
  get(u) { return this.req('GET', u); }
  post(u, b) { return this.req('POST', u, b ?? {}); }
  put(u, b) { return this.req('PUT', u, b); }
  patch(u, b) { return this.req('PATCH', u, b); }
  del(u) { return this.req('DELETE', u); }
  upload(buffer, filename, teamId) {
    const form = new FormData();
    form.append('teamId', String(teamId));
    form.append('file', new Blob([buffer]), filename);
    return this.req('POST', '/api/uploads', undefined, form);
  }
}

const admin = new Client();
const reviewer = new Client();
const gate = new Client();
const leadProd = new Client(); // oversees Production only
const leadBoth = new Client(); // oversees Production and Security
const T = {};
let ctx;
let leadProdId;

async function invite(client, email, role, teams) {
  const r = await admin.post('/api/users', { email, role, teams });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await client.post(`/api/invite/${r.data.inviteToken}`, { password: 'password123' })).status, 200);
  return r.data.id;
}

const entry = (over = {}) => ({
  name: 'Tola Ade', company: 'Stagecraft', position: 'Rigger', jobDescription: 'Lighting rig', workPeriod: 'Before & During Event', shirtSize: 'L',
  availability: Object.fromEntries(ctx.days.map((d) => [d.id, true])), ...over,
});

before(async () => {
  server = createApp(openDb(':memory:'), { serveClient: false }).listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  await admin.post('/api/auth/setup', { email: 'admin@example.com', password: 'password123', eventName: 'Fest', dates: SAMPLE_DAYS });
  ctx = (await admin.get('/api/event')).data;
  const staff = ctx.groups[0].id;
  for (const [name, company, shirtRequired] of [['Production', 'Stagecraft', true], ['Security', 'Stagecraft', true], ['Catering', 'Brightside', true]]) {
    const r = await admin.post('/api/teams', { groupId: staff, name, company, shirtRequired });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    T[name] = r.data.id;
  }
  await invite(reviewer, 'rev@example.com', 'reviewer');
  await invite(gate, 'gate@example.com', 'accreditor');
  assert.equal((await admin.post('/api/users', { email: 'nolead@example.com', role: 'team_lead', teams: [] })).status, 400);
  leadProdId = await invite(leadProd, 'prod@example.com', 'team_lead', [T.Production]);
  await invite(leadBoth, 'both@example.com', 'team_lead', [T.Production, T.Security]);
  await reviewer.post('/api/zones', { number: 1, name: 'General', accessDefinition: 'Arena' });
  ctx = (await admin.get('/api/event')).data;
});
after(() => server.close());

test('a Team Lead assigned Production only sees only Production', async () => {
  const ev = await leadProd.get('/api/event');
  assert.deepEqual(ev.data.teams.map((t) => t.name), ['Production']);
  assert.equal((await leadProd.post('/api/entries', { teamId: T.Security, action: 'submit', data: entry() })).status, 404);
  // Team Leads cannot reach review, accreditation or reconciliation.
  for (const url of ['/api/submissions', '/api/accredit/search?q=ab', '/api/reconcile', '/api/users', '/api/teams']) {
    assert.equal((await leadProd.get(url)).status, 403, url);
  }
});

let submittedId;
test('submitted entry is Pending in review, labelled with its author, hidden from Accreditors', async () => {
  const r = await leadProd.post('/api/entries', { teamId: T.Production, action: 'submit', data: entry() });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  submittedId = r.data.attendeeId;
  const queue = await reviewer.get('/api/submissions');
  const sub = queue.data.find((s) => s.team_name === 'Production');
  assert.ok(sub, 'individual entries submission exists');
  assert.equal(sub.pending, 1);
  const detail = await reviewer.get(`/api/submissions/${sub.id}`);
  const p = detail.data.attendees.find((a) => a.id === submittedId);
  assert.equal(p.status, 'pending');
  assert.equal(p.added_by, 'prod@example.com');
  assert.equal(p.team, 'Production');
  assert.equal((await gate.get(`/api/accredit/people/${submittedId}`)).status, 404);
  const mine = await leadProd.get('/api/entries');
  assert.equal(mine.data.find((e) => e.id === submittedId).status, 'submitted');
});

test('drafts: save, edit, submit; withdraw returns to drafts until the Reviewer acts', async () => {
  const d = await leadProd.post('/api/entries', { teamId: T.Production, action: 'draft', data: { name: 'Draft Person' } });
  assert.equal(d.status, 200);
  // Submitting an incomplete draft is refused.
  assert.equal((await leadProd.put(`/api/entries/drafts/${d.data.draftId}`, { action: 'submit', data: { name: 'Draft Person' } })).status, 400);
  const s = await leadProd.put(`/api/entries/drafts/${d.data.draftId}`, { action: 'submit', data: entry({ name: 'Draft Person' }) });
  assert.equal(s.status, 200);
  const w = await leadProd.post(`/api/entries/people/${s.data.attendeeId}/withdraw`);
  assert.equal(w.status, 200);
  const mine = (await leadProd.get('/api/entries')).data;
  assert.ok(mine.some((e) => e.kind === 'draft' && e.name === 'Draft Person'));
  assert.ok(!mine.some((e) => e.kind === 'person' && e.name === 'Draft Person'));
  // Another Team Lead cannot touch someone else's entry.
  assert.equal((await leadBoth.put(`/api/entries/people/${submittedId}`, { data: entry({ position: 'X' }) })).status, 404);
  // Edit own entry, then lock once the Reviewer acts.
  assert.equal((await leadProd.put(`/api/entries/people/${submittedId}`, { data: entry({ position: 'Head Rigger' }) })).status, 200);
  await reviewer.post('/api/attendees/bulk', { ids: [submittedId], action: 'zone', zoneId: ctx.zones[0].id });
  assert.equal((await leadProd.put(`/api/entries/people/${submittedId}`, { data: entry() })).status, 409);
  assert.equal((await leadProd.post(`/api/entries/people/${submittedId}/withdraw`)).status, 409);
});

test('approved list shows zoned + published people of assigned teams only', async () => {
  let approved = await leadProd.get('/api/tl/approved');
  assert.equal(approved.data.people.length, 0, 'not visible until published');
  const queue = await reviewer.get('/api/submissions');
  const sub = queue.data.find((s) => s.team_name === 'Production');
  assert.equal((await reviewer.post(`/api/submissions/${sub.id}/publish`)).status, 200);
  // Someone in Security (not Production's lead's team).
  const sec = await admin.post('/api/entries', { teamId: T.Security, action: 'submit', data: entry({ name: 'Sam Guard' }), zoneId: ctx.zones[0].id });
  assert.equal(sec.status, 200);
  const secSub = (await reviewer.get('/api/submissions')).data.find((s) => s.team_name === 'Security');
  await reviewer.post(`/api/submissions/${secSub.id}/publish`);

  approved = await leadProd.get('/api/tl/approved');
  assert.deepEqual(approved.data.people.map((p) => p.name), ['Tola Ade']);
  const both = await leadBoth.get('/api/tl/approved');
  assert.deepEqual(both.data.people.map((p) => p.name).sort(), ['Sam Guard', 'Tola Ade']);
  // Asking for another team's data returns nothing.
  assert.equal((await leadProd.get(`/api/tl/approved?teamId=${T.Security}`)).data.people.length, 0);
  // Admin zone at entry is logged as an override.
  const log = await admin.get('/api/audit?action=attendee.zoned_override');
  assert.equal(log.data.length, 1);
});

test('daily status: Accredited with time on day 2, Not yet on day 3', async () => {
  const [, day2, day3] = ctx.days;
  assert.equal((await gate.post(`/api/accredit/people/${submittedId}/attend`, { dayId: day2.id })).status, 200);
  const s2 = await leadProd.get(`/api/tl/status?dayId=${day2.id}`);
  const p2 = s2.data.people.find((p) => p.id === submittedId);
  assert.ok(p2.attendedAt);
  assert.equal(p2.shirt, 'no');
  assert.deepEqual(s2.data.teams.map((t) => [t.name, t.approved, t.accredited, t.notYet]), [['Production', 1, 1, 0]]);
  assert.equal(s2.data.perDay.find((d) => d.id === day2.id).accredited, 1);
  const s3 = await leadProd.get(`/api/tl/status?dayId=${day3.id}`);
  assert.equal(s3.data.people.find((p) => p.id === submittedId).attendedAt, null);
  // Counts match reconciliation for the same team and day.
  const rec = await admin.get(`/api/reconcile?dayId=${day2.id}&teamId=${T.Production}`);
  assert.equal(rec.data.totals.accredited_today, 1);
  assert.equal(rec.data.totals.approved, 1);
});

test('T-shirt off for Security: card shows No T-shirt and shirt cannot be collected', async () => {
  const sam = (await leadBoth.get('/api/tl/approved')).data.people.find((p) => p.name === 'Sam Guard');
  const r = await admin.patch(`/api/teams/${T.Security}`, { shirtRequired: false });
  assert.equal(r.status, 200);
  assert.equal(r.data.cleared, 1);
  const card = await gate.get(`/api/accredit/people/${sam.id}?dayId=${ctx.days[0].id}`);
  assert.equal(card.data.shirtRequired, false);
  assert.equal(card.data.shirtSize, '');
  assert.equal((await gate.post(`/api/accredit/people/${sam.id}/shirt`, { dayId: ctx.days[0].id })).status, 409);
  const st = await leadBoth.get(`/api/tl/status?teamId=${T.Security}`);
  assert.equal(st.data.people[0].shirt, 'no_tshirt');
  // Entry form for a No T-shirt team does not need a size.
  assert.equal((await leadBoth.post('/api/entries', { teamId: T.Security, action: 'submit', data: entry({ name: 'No Shirt', shirtSize: '' }) })).status, 200);
  const log = await admin.get('/api/audit?action=team.shirt_rule_changed');
  assert.equal(log.data[0].details.cleared, 1);
});

test('upload: one team, several companies; Team Leads upload to their own teams; No T-shirt cleared; clear-column', async () => {
  const people = [
    { name: 'Up One', company: 'Stagecraft', position: 'Runner', job: 'x', period: 'Before Event Only', size: 'M' },
    { name: 'Up Two', company: 'Lumen Stage', position: 'Rigger', job: 'x', period: 'Before Event Only', size: 'XL' },
    { name: 'Tola Ade', company: 'Lumen Stage', position: 'Rigger', job: 'x', period: 'Before Event Only', size: 'L' },
    { name: 'No Company', company: '', position: 'Runner', job: 'x', period: 'Before Event Only', size: 'S' },
  ];
  const buf = await buildTemplate({ team: 'Production', teamLead: 'Pat', days: SAMPLE_DAYS, people, rows: people.length });
  // A Team Lead can only upload to a team they oversee.
  assert.equal((await leadProd.upload(buf, 'prod.xlsx', T.Security)).status, 404);
  const p = await leadProd.upload(buf, 'prod.xlsx', T.Production);
  assert.equal(p.status, 200, JSON.stringify(p.data));
  assert.equal((await leadBoth.post(`/api/uploads/${p.data.id}/confirm`, { rows: [] })).status, 404, 'previews are private to their uploader');
  const byName = Object.fromEntries(p.data.rows.map((r) => [r.name, r]));
  assert.equal(byName['Up One'].company, 'Stagecraft');
  assert.equal(byName['Up Two'].company, 'Lumen Stage');
  assert.ok(byName['No Company'].issues.some((i) => i.code === 'missing_company' && i.blocking));
  // Same name, different company: a new person, flagged against the one already entered (both directions).
  assert.equal(byName['Tola Ade'].status, 'new');
  assert.ok(byName['Tola Ade'].issues.some((i) => i.code === 'duplicate_other' && /Production · Stagecraft/.test(i.message)));

  // Fix the company in the preview, clear the shirt size on two selected rows, confirm.
  const rows = p.data.rows.map((r) => {
    const fixed = r.name === 'No Company' ? { company: 'Shield Guard' } : {};
    const cleared = ['Up One', 'Up Two'].includes(r.name) ? { shirtSize: '', shirtCleared: true } : {};
    return { ...r, ...fixed, ...cleared, decision: r.issues.some((i) => i.code === 'duplicate_other') ? 'accept' : 'import' };
  });
  const ok = await leadProd.post(`/api/uploads/${p.data.id}/confirm`, { rows, clears: [{ column: 'shirt_size', scope: '2 selected rows', count: 2 }] });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.companies, 3);
  const log = await admin.get('/api/audit?action=column.cleared');
  assert.equal(log.data[0].details.cleared, 2);
  // Uploaded people show in the Team Lead's My entries, In review, marked as uploaded.
  const mine = (await leadProd.get('/api/entries')).data.filter((e) => e.uploaded);
  assert.equal(mine.length, 4);
  assert.ok(mine.every((e) => e.status === 'submitted'));
  // The whole team is one submission for the Reviewer, with everyone Pending until zoned.
  const sub = (await reviewer.get('/api/submissions')).data.find((s) => s.team_name === 'Production');
  const det = await reviewer.get(`/api/submissions/${sub.id}`);
  assert.equal(new Set(det.data.attendees.map((a) => a.company)).size, 3);
  assert.ok(det.data.attendees.find((a) => a.id === submittedId).also_in.length >= 1);

  // Security does not receive T-shirts: sizes in its files are cleared at import.
  const sec = await admin.upload(await buildTemplate({ days: SAMPLE_DAYS, rows: 1, people: [{ name: 'Gate Guard', company: 'Shield Guard', position: 'Guard', job: 'x', period: 'Before Event Only', size: 'XL' }] }), 'sec.xlsx', T.Security);
  assert.equal(sec.data.rows[0].shirtSize, '');
  // An Admin uploading on a Team Lead's behalf: the Team Lead sees those people in My entries, view only.
  assert.equal((await admin.post(`/api/uploads/${sec.data.id}/confirm`, { rows: sec.data.rows.map((r) => ({ ...r, decision: r.issues.length ? 'accept' : 'import' })) })).status, 200);
  const both = (await leadBoth.get('/api/entries')).data.find((e) => e.name === 'Gate Guard');
  assert.ok(both, 'admin upload visible to the Team Lead of that team');
  assert.equal(both.uploaded, true);
  assert.equal(both.addedBy, 'admin@example.com');
  assert.equal(both.editable, false);
  assert.equal((await leadBoth.put(`/api/entries/people/${both.id}`, { data: entry({ name: 'Gate Guard' }) })).status, 404);
  assert.ok(!(await leadProd.get('/api/entries')).data.some((e) => e.name === 'Gate Guard'), 'not visible outside the team');

  // Team page clear-column on selected people only; required columns are never offered.
  const team = await admin.get(`/api/teams/${T.Production}`);
  const target = team.data.people.find((x) => x.name === 'Tola Ade' && x.shirt_size);
  const cl = await admin.post(`/api/teams/${T.Production}/clear-column`, { column: 'shirt_size', attendeeIds: [target.id] });
  assert.equal(cl.data.cleared, 1);
  assert.equal((await admin.post(`/api/teams/${T.Production}/clear-column`, { column: 'name' })).status, 400);
});

test('admin adding a person already in a bulk upload sees the match first', async () => {
  const dup = await admin.get(`/api/entries/duplicates?name=${encodeURIComponent('up one')}`);
  assert.equal(dup.data.length, 1);
  assert.deepEqual(dup.data[0], { name: 'Up One', team: 'Production', company: 'Stagecraft', position: 'Runner' });
  const tl = await leadProd.get(`/api/entries/duplicates?name=${encodeURIComponent('Sam Guard')}`);
  assert.equal(tl.data[0].team, 'Security', 'Team Leads see name, team and company only');
  assert.deepEqual(Object.keys(tl.data[0]).sort(), ['company', 'name', 'position', 'team']);
});

test('removing a team from a Team Lead takes effect immediately; drafts stay for the Admin', async () => {
  const d = await leadBoth.post('/api/entries', { teamId: T.Security, action: 'draft', data: { name: 'Kept Draft' } });
  assert.equal(d.status, 200);
  const users = (await admin.get('/api/users')).data;
  const both = users.find((u) => u.email === 'both@example.com');
  assert.equal((await admin.patch(`/api/users/${both.id}`, { teams: [] })).status, 400, 'at least one team');
  assert.equal((await admin.patch(`/api/users/${both.id}`, { teams: [T.Production] })).status, 200);
  const approved = await leadBoth.get('/api/tl/approved');
  assert.ok(!approved.data.people.some((p) => p.team === 'Security'));
  assert.ok(!(await leadBoth.get('/api/entries')).data.some((e) => e.name === 'Kept Draft'));
  assert.equal((await leadBoth.get(`/api/entries/drafts/${d.data.draftId}`)).status, 404);
  const team = await admin.get(`/api/teams/${T.Security}`);
  assert.ok(team.data.drafts.some((x) => x.data.name === 'Kept Draft'));
  const log = await admin.get('/api/audit?action=user.teams_changed');
  assert.deepEqual(log.data[0].details.to, ['Production']);
});

test('teams: archive blocks new entries, delete only when empty; deactivated lead keeps entries', async () => {
  assert.equal((await admin.del(`/api/teams/${T.Production}`)).status, 409);
  assert.equal((await admin.patch(`/api/teams/${T.Production}`, { archived: true })).status, 200);
  assert.equal((await leadProd.post('/api/entries', { teamId: T.Production, action: 'submit', data: entry({ name: 'Late' }) })).status, 409);
  await admin.patch(`/api/teams/${T.Production}`, { archived: false });
  assert.equal((await admin.del(`/api/teams/${T.Catering}`)).status, 200);
  await admin.patch(`/api/users/${leadProdId}`, { active: false });
  assert.equal((await leadProd.get('/api/entries')).status, 401);
  const team = await admin.get(`/api/teams/${T.Production}`);
  assert.ok(team.data.people.some((p) => p.added_by === 'prod@example.com'));
});

test('Reviewer edits work period, days and a note; Team Lead sees the note once decided', async () => {
  const lead = new Client();
  await invite(lead, 'notes@example.com', 'team_lead', [T.Production]);
  const a = await lead.post('/api/entries', { teamId: T.Production, action: 'submit', data: entry({ name: 'Noted Person', workPeriod: 'Before Event Only' }) });
  const b = await lead.post('/api/entries', { teamId: T.Production, action: 'submit', data: entry({ name: 'Removed Person' }) });
  const id = a.data.attendeeId;
  const [d1, d2] = ctx.days;
  assert.equal((await lead.patch(`/api/attendees/${id}/review`, { note: 'x' })).status, 403);
  const r = await reviewer.patch(`/api/attendees/${id}/review`, {
    workPeriod: 'Before & During Event', availability: { [d1.id]: false, [d2.id]: true }, note: 'Approved for backstage on show days only',
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await reviewer.patch(`/api/attendees/${id}/review`, { workPeriod: 'Sometimes' })).status, 400);
  const sub = (await reviewer.get('/api/submissions')).data.find((s) => s.team_name === 'Production');
  const p = (await reviewer.get(`/api/submissions/${sub.id}`)).data.attendees.find((x) => x.id === id);
  assert.equal(p.work_period, 'Before & During Event');
  assert.equal(p.availability[d1.id], false);
  assert.equal(p.review_note, 'Approved for backstage on show days only');
  // Not visible to the Team Lead while still in review.
  assert.equal((await lead.get('/api/entries')).data.find((e) => e.id === id).note, null);
  await reviewer.post('/api/attendees/bulk', { ids: [id], action: 'zone', zoneId: ctx.zones[0].id });
  await reviewer.patch(`/api/attendees/${b.data.attendeeId}/review`, { note: 'Not needed on site' });
  await reviewer.post('/api/attendees/bulk', { ids: [b.data.attendeeId], action: 'remove' });
  const mine = (await lead.get('/api/entries')).data;
  assert.equal(mine.find((e) => e.id === id).note.text, 'Approved for backstage on show days only');
  assert.equal(mine.find((e) => e.id === b.data.attendeeId).status, 'not_approved');
  assert.equal(mine.find((e) => e.id === b.data.attendeeId).note.text, 'Not needed on site');
  const log = await admin.get('/api/audit?action=attendee.');
  const actions = new Set(log.data.map((l) => l.action));
  for (const x of ['attendee.work_period_changed', 'attendee.availability_changed', 'attendee.note_saved']) assert.ok(actions.has(x), x);
});
