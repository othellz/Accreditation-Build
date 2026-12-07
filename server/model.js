import { HttpError, todayISO } from './util.js';

/**
 * Key rule: a person is visible to Accreditors only when not removed, zoned, and in a published
 * submission (walk-ups added on site have no submission and are visible once zoned).
 * Use with `attendees a LEFT JOIN submissions s ON s.id = a.submission_id`.
 */
export const VISIBLE_SQL = `(a.removed = 0 AND a.zone_id IS NOT NULL AND
  ((a.submission_id IS NULL AND a.walkup_reason IS NOT NULL) OR s.status = 'published'))`;

export function getEvent(db) {
  return db.prepare('SELECT * FROM events ORDER BY id LIMIT 1').get() || null;
}

export function requireEvent(db) {
  const ev = getEvent(db);
  if (!ev) throw new HttpError(409, 'No event is set up yet. An Admin must create the event first.');
  return ev;
}

export function getDays(db, eventId) {
  return db.prepare('SELECT id, date, closed_at, closed_by FROM event_days WHERE event_id = ? ORDER BY date').all(eventId);
}

export function getDay(db, eventId, dayId) {
  const day = db.prepare('SELECT * FROM event_days WHERE id = ? AND event_id = ?').get(dayId, eventId);
  if (!day) throw new HttpError(404, 'Event day not found');
  return day;
}

/** The event day matching today's date, else the next upcoming day, else the last day. */
export function defaultDay(days) {
  if (!days.length) return null;
  const today = todayISO();
  return days.find((d) => d.date === today) || days.find((d) => d.date > today) || days[days.length - 1];
}

export function reviewStatus(a) {
  if (a.removed) return 'removed';
  if (a.zone_id) return 'zoned';
  return 'pending';
}

export function submissionCounts(db, submissionId) {
  return db.prepare(`SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN removed = 0 AND zone_id IS NOT NULL THEN 1 ELSE 0 END) AS zoned,
      SUM(CASE WHEN removed = 1 THEN 1 ELSE 0 END) AS removed,
      SUM(CASE WHEN removed = 0 AND zone_id IS NULL THEN 1 ELSE 0 END) AS pending
    FROM attendees WHERE submission_id = ?`).get(submissionId);
}

export function isVisible(db, attendeeId) {
  return !!db.prepare(`SELECT 1 FROM attendees a LEFT JOIN submissions s ON s.id = a.submission_id
    WHERE a.id = ? AND ${VISIBLE_SQL}`).get(attendeeId);
}

/** Teams a Team Lead oversees (read fresh on every request so changes apply at once); null = no team limit. */
export function teamScope(db, user) {
  if (user.role !== 'team_lead') return null;
  return db.prepare(`SELECT ut.team_id FROM user_teams ut JOIN teams t ON t.id = ut.team_id WHERE ut.user_id = ?`)
    .all(user.id).map((r) => r.team_id);
}

/** Load a team the user may work with. Writing needs an active (not archived) team. */
export function teamForUser(db, eventId, user, teamId, { write = false } = {}) {
  const team = db.prepare('SELECT * FROM teams WHERE id = ? AND event_id = ?').get(Number(teamId), eventId);
  const scope = teamScope(db, user);
  if (!team || (scope && !scope.includes(team.id))) throw new HttpError(404, 'Team not found');
  if (write && team.archived) throw new HttpError(409, `Team ${team.name} is archived and cannot take new entries`);
  return team;
}

/** SQL fragment + params limiting `alias.team_id` to the user's teams. */
export function scopeSql(db, user, alias = 'a') {
  const scope = teamScope(db, user);
  if (!scope) return { sql: '1=1', params: [] };
  if (!scope.length) return { sql: '0=1', params: [] };
  return { sql: `${alias}.team_id IN (${scope.map(() => '?').join(',')})`, params: scope };
}

/** The team's submission: everyone in a team (uploaded or added one at a time) is reviewed together. */
export function teamSubmission(db, team) {
  let sub = db.prepare('SELECT * FROM submissions WHERE team_id = ? ORDER BY id LIMIT 1').get(team.id);
  if (!sub) {
    const info = db.prepare(`INSERT INTO submissions (event_id, group_id, kind, team_id, company, company_key)
      VALUES (?,?, 'upload', ?,?,?)`).run(team.event_id, team.group_id, team.id, team.name, `team:${team.id}`);
    sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(Number(info.lastInsertRowid));
  }
  return sub;
}
