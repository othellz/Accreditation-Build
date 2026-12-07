import { DatabaseSync } from 'node:sqlite';
import { nameKey } from './util.js';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK (role IN ('accreditor','reviewer','admin','team_lead')),
  password_hash TEXT,
  invite_token TEXT UNIQUE,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

-- One active event at a time (v1). Settings live on the event.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  zone_limit INTEGER NOT NULL DEFAULT 10,
  retention_date TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS event_days (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id),
  date TEXT NOT NULL,              -- YYYY-MM-DD
  closed_at TEXT,
  closed_by INTEGER REFERENCES users(id),
  snapshot TEXT,                   -- JSON reconciliation locked at close
  UNIQUE (event_id, date)
);

CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id),
  name TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  UNIQUE (event_id, name)
);

-- A team is a named list of people under a group, usually run by a Team Lead. People in it can come
-- from different companies; each person carries their own company. A team is one submission for review.
CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id),
  group_id INTEGER NOT NULL REFERENCES groups(id),
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  company TEXT NOT NULL DEFAULT '',            -- unused: companies are per person
  shirt_required INTEGER NOT NULL DEFAULT 1,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (event_id, name_key)
);

-- Teams a Team Lead oversees.
CREATE TABLE IF NOT EXISTS user_teams (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, team_id)
);

-- Individual entries saved as drafts (not yet in review).
CREATE TABLE IF NOT EXISTS entry_drafts (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id),
  team_id INTEGER NOT NULL REFERENCES teams(id),
  data TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS zones (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id),
  number INTEGER NOT NULL,
  name TEXT NOT NULL,
  code TEXT NOT NULL DEFAULT '',
  access_definition TEXT NOT NULL DEFAULT '',
  wristband TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  UNIQUE (event_id, number)
);

CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id),
  group_id INTEGER NOT NULL REFERENCES groups(id),
  kind TEXT NOT NULL DEFAULT 'upload' CHECK (kind IN ('upload','individual')),
  team_id INTEGER REFERENCES teams(id),        -- the team this submission is for (one per team)
  company TEXT NOT NULL,
  company_key TEXT NOT NULL,
  team_lead TEXT NOT NULL DEFAULT '',
  contact_number TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded','in_review','published')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  published_at TEXT,
  published_by INTEGER REFERENCES users(id)
);

-- Every uploaded original file is kept for reference.
CREATE TABLE IF NOT EXISTS submission_files (
  id INTEGER PRIMARY KEY,
  submission_id INTEGER NOT NULL REFERENCES submissions(id),
  filename TEXT NOT NULL,
  content BLOB NOT NULL,
  uploaded_by INTEGER REFERENCES users(id),
  uploaded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  summary TEXT
);

-- Upload previews waiting for the Admin to confirm.
CREATE TABLE IF NOT EXISTS pending_uploads (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id),
  group_id INTEGER NOT NULL REFERENCES groups(id),
  filename TEXT NOT NULL,
  content BLOB NOT NULL,
  parsed TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS attendees (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id),
  submission_id INTEGER REFERENCES submissions(id),   -- NULL for walk-ups
  group_id INTEGER NOT NULL REFERENCES groups(id),
  team_id INTEGER REFERENCES teams(id),
  company TEXT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  position TEXT NOT NULL DEFAULT '',
  job_description TEXT NOT NULL DEFAULT '',
  work_period TEXT NOT NULL DEFAULT '',
  shirt_size TEXT NOT NULL DEFAULT '',
  zone_id INTEGER REFERENCES zones(id),
  removed INTEGER NOT NULL DEFAULT 0,
  removed_at TEXT,
  removed_by INTEGER REFERENCES users(id),
  import_flag TEXT,           -- new | changed | missing (latest re-upload result)
  import_issues TEXT,         -- JSON array of issue strings accepted at import
  walkup_reason TEXT,
  created_by INTEGER REFERENCES users(id),     -- who added the person (form or upload)
  source TEXT,                                 -- 'form' | 'upload' (NULL for people that predate this)
  reviewed_at TEXT,                            -- first zone/remove action by a Reviewer
  review_note TEXT,                            -- Reviewer's note, shown to the Team Lead once decided
  review_note_at TEXT,
  review_note_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS availability (
  attendee_id INTEGER NOT NULL REFERENCES attendees(id) ON DELETE CASCADE,
  day_id INTEGER NOT NULL REFERENCES event_days(id) ON DELETE CASCADE,
  available INTEGER NOT NULL,
  PRIMARY KEY (attendee_id, day_id)
);

-- One-time shirt flag: the primary key makes a second issue impossible.
CREATE TABLE IF NOT EXISTS shirt_collections (
  attendee_id INTEGER PRIMARY KEY REFERENCES attendees(id),
  day_id INTEGER NOT NULL REFERENCES event_days(id),
  size TEXT NOT NULL,
  at TEXT NOT NULL,
  by_user INTEGER NOT NULL REFERENCES users(id)
);

-- One attendance record per person per day.
CREATE TABLE IF NOT EXISTS attendance (
  id INTEGER PRIMARY KEY,
  attendee_id INTEGER NOT NULL REFERENCES attendees(id),
  day_id INTEGER NOT NULL REFERENCES event_days(id),
  zone_id INTEGER REFERENCES zones(id),       -- wristband zone issued
  outside_availability INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL,
  by_user INTEGER NOT NULL REFERENCES users(id),
  UNIQUE (attendee_id, day_id)
);
CREATE INDEX IF NOT EXISTS idx_attendance_day ON attendance(day_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  entity TEXT,
  entity_id INTEGER,
  details TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id);

-- The audit log is append-only.
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit log is immutable'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit log is immutable'); END;
`;

const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_att_sub ON attendees(submission_id);
CREATE INDEX IF NOT EXISTS idx_att_event_name ON attendees(event_id, name_key);
CREATE INDEX IF NOT EXISTS idx_att_company ON attendees(event_id, company);
CREATE INDEX IF NOT EXISTS idx_att_team ON attendees(team_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_upload ON submissions(event_id, company_key) WHERE kind = 'upload';
CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_individual ON submissions(team_id) WHERE kind = 'individual';
`;

const tableSql = (db, name) => db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name)?.sql || '';
const hasColumn = (db, table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);

/** Rebuild a table with its new definition (SQLite cannot drop constraints in place). */
function rebuild(db, table, columnsToCopy) {
  const newSql = SCHEMA.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`))[0]
    .replace(`CREATE TABLE IF NOT EXISTS ${table} (`, `CREATE TABLE ${table}__new (`);
  db.exec(newSql);
  const cols = columnsToCopy.join(', ');
  db.exec(`INSERT INTO ${table}__new (${cols}) SELECT ${cols} FROM ${table}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${table}__new RENAME TO ${table}`);
}

/** Upgrade databases created before teams and Team Leads existed. */
function migrate(db) {
  const needUsers = tableSql(db, 'users') && !tableSql(db, 'users').includes('team_lead');
  const needSubs = tableSql(db, 'submissions') && !hasColumn(db, 'submissions', 'kind');
  const needAtt = tableSql(db, 'attendees') && !hasColumn(db, 'attendees', 'team_id');
  if (!needUsers && !needSubs && !needAtt) return;
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    if (needUsers) rebuild(db, 'users', ['id', 'email', 'name', 'role', 'password_hash', 'invite_token', 'active', 'created_at']);
    if (needSubs) {
      rebuild(db, 'submissions', ['id', 'event_id', 'group_id', 'company', 'company_key', 'team_lead', 'contact_number',
        'status', 'created_at', 'updated_at', 'published_at', 'published_by']);
    }
    if (needAtt) {
      for (const col of ['team_id INTEGER REFERENCES teams(id)', 'created_by INTEGER REFERENCES users(id)', 'reviewed_at TEXT']) {
        if (!hasColumn(db, 'attendees', col.split(' ')[0])) db.exec(`ALTER TABLE attendees ADD COLUMN ${col}`);
      }
      // One team per (group, company) for people that predate teams.
      const pairs = db.prepare('SELECT DISTINCT event_id, group_id, company FROM attendees WHERE team_id IS NULL').all();
      const groupName = db.prepare('SELECT name FROM groups WHERE id = ?');
      const insertTeam = db.prepare('INSERT INTO teams (event_id, group_id, name, name_key, company) VALUES (?,?,?,?,?)');
      const findTeam = db.prepare('SELECT id FROM teams WHERE event_id = ? AND name_key = ?');
      for (const p of pairs) {
        let name = p.company;
        let key = nameKey(name);
        if (findTeam.get(p.event_id, key)) { name = `${p.company} (${groupName.get(p.group_id)?.name})`; key = nameKey(name); }
        const id = findTeam.get(p.event_id, key)?.id ?? Number(insertTeam.run(p.event_id, p.group_id, name, key, p.company).lastInsertRowid);
        db.prepare('UPDATE attendees SET team_id = ? WHERE team_id IS NULL AND event_id = ? AND group_id = ? AND company = ?')
          .run(id, p.event_id, p.group_id, p.company);
      }
      // Anyone already zoned or removed has been reviewed.
      db.exec('UPDATE attendees SET reviewed_at = updated_at WHERE reviewed_at IS NULL AND (zone_id IS NOT NULL OR removed = 1)');
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/** Columns added after a table first shipped; safe to run on every start. */
function addColumns(db) {
  const cols = { attendees: ['review_note TEXT', 'review_note_at TEXT', 'review_note_by INTEGER REFERENCES users(id)', 'source TEXT'] };
  for (const [table, defs] of Object.entries(cols)) {
    for (const def of defs) if (!hasColumn(db, table, def.split(' ')[0])) db.exec(`ALTER TABLE ${table} ADD COLUMN ${def}`);
  }
}

/**
 * One submission per team. Databases from before this rule kept one submission per company file plus
 * one per team for individual entries; move everyone into their team's submission.
 */
function consolidateTeamSubmissions(db) {
  const stray = db.prepare(`SELECT DISTINCT a.team_id FROM attendees a LEFT JOIN submissions s ON s.id = a.submission_id
    WHERE a.submission_id IS NOT NULL AND a.team_id IS NOT NULL AND (s.team_id IS NULL OR s.team_id != a.team_id)`).all();
  const dupes = db.prepare(`SELECT team_id FROM submissions WHERE team_id IS NOT NULL GROUP BY team_id HAVING COUNT(*) > 1`).all();
  if (!stray.length && !dupes.length) return;
  const rank = { uploaded: 0, in_review: 1, published: 2 };
  db.exec('BEGIN');
  try {
    const teams = new Set([...stray, ...dupes].map((r) => r.team_id));
    for (const teamId of teams) {
      const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(teamId);
      if (!team) continue;
      const sources = db.prepare(`SELECT DISTINCT s.* FROM submissions s JOIN attendees a ON a.submission_id = s.id WHERE a.team_id = ?
        UNION SELECT * FROM submissions WHERE team_id = ?`).all(teamId, teamId);
      let target = db.prepare('SELECT * FROM submissions WHERE team_id = ? ORDER BY id LIMIT 1').get(teamId);
      if (!target) {
        const id = Number(db.prepare(`INSERT INTO submissions (event_id, group_id, kind, team_id, company, company_key) VALUES (?,?, 'upload', ?,?,?)`)
          .run(team.event_id, team.group_id, teamId, team.name, `team:${teamId}`).lastInsertRowid);
        target = db.prepare('SELECT * FROM submissions WHERE id = ?').get(id);
      }
      // Keep people visible at the gate: published if any source was published.
      const best = sources.reduce((m, x) => (rank[x.status] > rank[m.status] ? x : m), target);
      const lead = sources.find((x) => x.team_lead) || {};
      db.prepare(`UPDATE submissions SET company = ?, status = ?, published_at = COALESCE(published_at, ?), published_by = COALESCE(published_by, ?),
          team_lead = CASE WHEN team_lead = '' THEN ? ELSE team_lead END, contact_number = CASE WHEN contact_number = '' THEN ? ELSE contact_number END
          WHERE id = ?`).run(team.name, best.status, best.published_at ?? null, best.published_by ?? null, lead.team_lead || '', lead.contact_number || '', target.id);
      db.prepare('UPDATE attendees SET submission_id = ? WHERE team_id = ? AND submission_id IS NOT NULL').run(target.id, teamId);
      for (const src of sources) {
        if (src.id === target.id) continue;
        db.prepare('UPDATE submission_files SET submission_id = ? WHERE submission_id = ?').run(target.id, src.id);
      }
    }
    db.exec(`DELETE FROM submissions WHERE id NOT IN (SELECT DISTINCT submission_id FROM attendees WHERE submission_id IS NOT NULL)
      AND id NOT IN (SELECT DISTINCT submission_id FROM submission_files) AND (team_id IS NULL OR id NOT IN (SELECT MIN(id) FROM submissions GROUP BY team_id))`);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate(db);
  addColumns(db);
  db.exec(INDEXES);
  consolidateTeamSubmissions(db);
  return db;
}

/** Run fn inside a transaction (node:sqlite has no helper). */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
