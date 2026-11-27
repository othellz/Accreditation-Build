// Demo data for a dry run: users for each role, the Flytime Fest event, sample zones
// and two company submissions waiting for review. Only runs on an empty database.
import { openDb, tx } from './db.js';
import { hashPassword } from './auth.js';
import { createEvent } from './routes/admin.js';
import { buildTemplate } from './template.js';
import { parseWorkbook, validateRows, commitImport } from './importer.js';
import { samplePeople, SAMPLE_DAYS, SAMPLE_TEAMS } from './sampleData.js';
import { nameKey } from './util.js';
import { getDays } from './model.js';

const dbFile = process.env.DB_FILE || 'data/accreditation.db';
const db = openDb(dbFile);
if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) {
  console.error(`${dbFile} already has data. Delete it first to reseed.`);
  process.exit(1);
}

const PASSWORD = process.env.SEED_PASSWORD || 'password123';
const users = [
  ['admin@example.com', 'Ada Admin', 'admin'],
  ['reviewer@example.com', 'Rita Reviewer', 'reviewer'],
  ['gate1@example.com', 'Gate One', 'accreditor'],
  ['gate2@example.com', 'Gate Two', 'accreditor'],
  ['lead.production@example.com', 'Pat Production', 'team_lead', ['Production', 'Security']],
  ['lead.brightside@example.com', 'Bisi Brightside', 'team_lead', ['Brand Activation']],
];

const zones = [
  [1, 'General', 'GEN', 'Arena floor, food court and public toilets', 'White'],
  [2, 'Production', 'PRD', 'Arena floor, production yard and loading bay', 'Blue'],
  [3, 'Backstage', 'BKS', 'Backstage and artist village', 'Red'],
  [4, 'VIP', 'VIP', 'VIP lounge and VIP bar', 'Gold'],
  [5, 'All access', 'AAA', 'Every area, including stage and control room', 'Black'],
];

const ids = tx(db, () => {
  const out = {};
  const userIds = {};
  for (const [email, name, role] of users) {
    const info = db.prepare('INSERT INTO users (email, name, role, password_hash) VALUES (?,?,?,?)').run(email, name, role, hashPassword(PASSWORD));
    out[role] = out[role] || Number(info.lastInsertRowid);
    userIds[email] = Number(info.lastInsertRowid);
  }
  out.event = createEvent(db, out.admin, 'Flytime Fest 2026', SAMPLE_DAYS);
  const groupIds = db.prepare('SELECT id FROM groups WHERE event_id = ? ORDER BY id').all(out.event).map((g) => g.id);
  out.teams = {};
  for (const [name, company, gi, shirts] of SAMPLE_TEAMS) {
    out.teams[name] = Number(db.prepare('INSERT INTO teams (event_id, group_id, name, name_key, company, shirt_required) VALUES (?,?,?,?,?,?)')
      .run(out.event, groupIds[gi], name, nameKey(name), company, shirts ? 1 : 0).lastInsertRowid);
  }
  for (const [email, , , teams] of users) {
    for (const t of teams || []) db.prepare('INSERT INTO user_teams (user_id, team_id) VALUES (?,?)').run(userIds[email], out.teams[t]);
  }
  const ins = db.prepare('INSERT INTO zones (event_id, number, name, code, access_definition, wristband) VALUES (?,?,?,?,?,?)');
  for (const z of zones) ins.run(out.event, ...z);
  return out;
});

const days = getDays(db, ids.event);
const samples = samplePeople();
for (const s of samples) {
  const buf = await buildTemplate({ ...s, days: SAMPLE_DAYS, rows: s.people.length + 5 });
  const parsed = await parseWorkbook(buf, days);
  const rows = validateRows(db, ids.event, { company: parsed.company, defaultTeamId: ids.teams[s.team], rows: parsed.rows });
  tx(db, () => commitImport(db, {
    eventId: ids.event, defaultTeamId: ids.teams[s.team], company: parsed.company, teamLead: parsed.teamLead,
    contactNumber: parsed.contactNumber, rows, dayIds: parsed.dayIds, filename: s.file, content: buf, userId: ids.admin,
  }));
}

console.log(`Seeded ${dbFile}`);
console.log(`Sign in with any of these (password: ${PASSWORD}):`);
for (const [email, , role, teams] of users) console.log(`  ${role.padEnd(10)} ${email}${teams ? `  (teams: ${teams.join(', ')})` : ''}`);
