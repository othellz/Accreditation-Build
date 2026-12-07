import { Router } from 'express';
import { requireRole } from '../auth.js';
import { tx } from '../db.js';
import {
  HttpError, audit, cleanText, intParam, nameKey, nowISO, normalizeShirtSize, normalizeWorkPeriod, SHIRT_SIZES, WORK_PERIODS,
} from '../util.js';
import {
  VISIBLE_SQL, requireEvent, getDays, getDay, defaultDay, teamForUser, scopeSql, teamSubmission,
} from '../model.js';
import { duplicatesOf } from '../importer.js';

// Columns the Admin may clear in one action. Name and team are required and never offered.
export const CLEARABLE = {
  shirt_size: 'T-shirt size',
  position: 'Position',
  job_description: 'Event job description',
  work_period: 'Work period',
};

/** Validate an individual entry. Drafts only need a name; submissions need the full row. */
function readEntry(db, ev, team, user, body, { draft }) {
  const d = body || {};
  const name = cleanText(d.name);
  if (!name) throw new HttpError(400, 'Name is required');
  const workPeriod = d.workPeriod ? normalizeWorkPeriod(d.workPeriod) : null;
  if (d.workPeriod && !workPeriod) throw new HttpError(400, `Work period must be ${WORK_PERIODS.join(' or ')}`);
  let shirtSize = '';
  if (team.shirt_required) {
    shirtSize = d.shirtSize ? normalizeShirtSize(d.shirtSize) : null;
    if (d.shirtSize && !shirtSize) throw new HttpError(400, `T-shirt size must be one of ${SHIRT_SIZES.join(', ')}`);
  }
  if (!draft) {
    if (!workPeriod) throw new HttpError(400, 'Choose a work period');
    if (team.shirt_required && !shirtSize) throw new HttpError(400, 'Choose a T-shirt size');
  }
  const days = getDays(db, ev.id);
  const availability = {};
  for (const day of days) availability[day.id] = !!d.availability?.[day.id];
  // Each person carries their own company; a team can mix companies.
  const company = cleanText(d.company);
  if (!draft && !company) throw new HttpError(400, 'Company is required');
  return {
    name, company, position: cleanText(d.position), jobDescription: String(d.jobDescription || '').trim(),
    workPeriod: workPeriod || '', shirtSize: shirtSize || '', availability,
  };
}

function entryStatus(a) {
  if (a.removed) return 'not_approved';
  if (a.visible) return 'approved';
  return 'submitted';
}

export function teamRoutes(db) {
  const r = Router();
  const admin = requireRole();
  const lead = requireRole('team_lead');

  // ---------- Teams (F24, F25) ----------

  r.get('/teams', admin, (_req, res) => {
    const ev = requireEvent(db);
    res.json(db.prepare(`SELECT t.*, g.name AS group_name,
        (SELECT COUNT(*) FROM attendees a WHERE a.team_id = t.id) AS people,
        (SELECT COUNT(*) FROM attendees a WHERE a.team_id = t.id AND a.removed = 0 AND a.zone_id IS NULL) AS pending,
        (SELECT COUNT(*) FROM entry_drafts d WHERE d.team_id = t.id) AS drafts,
        (SELECT COUNT(DISTINCT a.company) FROM attendees a WHERE a.team_id = t.id) AS companies,
        (SELECT group_concat(COALESCE(NULLIF(u.name, ''), u.email), ', ') FROM user_teams ut JOIN users u ON u.id = ut.user_id
           WHERE ut.team_id = t.id AND u.active = 1) AS leads
      FROM teams t JOIN groups g ON g.id = t.group_id WHERE t.event_id = ? ORDER BY g.id, t.name`).all(ev.id));
  });

  r.post('/teams', admin, (req, res) => {
    const ev = requireEvent(db);
    const b = req.body || {};
    const name = cleanText(b.name);
    if (!name) throw new HttpError(400, 'Team name is required');
    const group = db.prepare('SELECT * FROM groups WHERE id = ? AND event_id = ? AND archived = 0').get(Number(b.groupId), ev.id);
    if (!group) throw new HttpError(400, 'Pick an active accreditation group');
    try {
      const info = db.prepare(`INSERT INTO teams (event_id, group_id, name, name_key, company, shirt_required) VALUES (?,?,?,?,'',?)`)
        .run(ev.id, group.id, name, nameKey(name), b.shirtRequired === false ? 0 : 1);
      const id = Number(info.lastInsertRowid);
      audit(db, req.user.id, 'team.created', 'team', id, { name, group: group.name, shirtRequired: b.shirtRequired !== false });
      res.json({ id });
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'A team with this name exists');
      throw e;
    }
  });

  r.patch('/teams/:id', admin, (req, res) => {
    const ev = requireEvent(db);
    const team = teamForUser(db, ev.id, req.user, intParam(req.params.id));
    const b = req.body || {};
    const people = db.prepare('SELECT COUNT(*) AS n FROM attendees WHERE team_id = ?').get(team.id).n;
    const next = {
      name: b.name !== undefined ? cleanText(b.name) : team.name,
      group_id: b.groupId !== undefined ? Number(b.groupId) : team.group_id,
      archived: b.archived !== undefined ? (b.archived ? 1 : 0) : team.archived,
      shirt_required: b.shirtRequired !== undefined ? (b.shirtRequired ? 1 : 0) : team.shirt_required,
    };
    if (!next.name) throw new HttpError(400, 'Team name is required');
    if (people && next.group_id !== team.group_id) {
      throw new HttpError(409, 'The group can only change while the team has no people');
    }
    if (next.group_id !== team.group_id && !db.prepare('SELECT 1 FROM groups WHERE id = ? AND event_id = ?').get(next.group_id, ev.id)) {
      throw new HttpError(400, 'Pick a group');
    }
    const result = tx(db, () => {
      try {
        db.prepare('UPDATE teams SET name = ?, name_key = ?, group_id = ?, archived = ?, shirt_required = ? WHERE id = ?')
          .run(next.name, nameKey(next.name), next.group_id, next.archived, next.shirt_required, team.id);
      } catch (e) {
        if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'A team with this name exists');
        throw e;
      }
      db.prepare('UPDATE submissions SET company = ?, group_id = ? WHERE team_id = ?').run(next.name, next.group_id, team.id);
      let cleared = 0;
      // The team setting always wins: switching shirts off clears every size in the team.
      if (team.shirt_required && !next.shirt_required) {
        cleared = Number(db.prepare(`UPDATE attendees SET shirt_size = '', updated_at = ? WHERE team_id = ? AND shirt_size != ''`)
          .run(nowISO(), team.id).changes);
        for (const d of db.prepare('SELECT id, data FROM entry_drafts WHERE team_id = ?').all(team.id)) {
          db.prepare('UPDATE entry_drafts SET data = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(d.data), shirtSize: '' }), d.id);
        }
      }
      if (team.shirt_required !== next.shirt_required) {
        audit(db, req.user.id, 'team.shirt_rule_changed', 'team', team.id, { team: next.name, shirtRequired: !!next.shirt_required, cleared });
      }
      if (team.name !== next.name || team.archived !== next.archived || team.group_id !== next.group_id) {
        audit(db, req.user.id, next.archived && !team.archived ? 'team.archived' : 'team.updated', 'team', team.id, {
          from: { name: team.name, archived: team.archived }, to: { name: next.name, archived: next.archived },
        });
      }
      return { cleared };
    });
    res.json({ ok: true, ...result });
  });

  // A team with people (or drafts) cannot be deleted; archive it instead.
  r.delete('/teams/:id', admin, (req, res) => {
    const ev = requireEvent(db);
    const team = teamForUser(db, ev.id, req.user, intParam(req.params.id));
    const used = db.prepare(`SELECT (SELECT COUNT(*) FROM attendees WHERE team_id = ?) + (SELECT COUNT(*) FROM entry_drafts WHERE team_id = ?) AS n`)
      .get(team.id, team.id).n;
    if (used) throw new HttpError(409, 'This team has people or drafts. Archive it instead.');
    tx(db, () => {
      db.prepare('DELETE FROM submission_files WHERE submission_id IN (SELECT id FROM submissions WHERE team_id = ?)').run(team.id);
      db.prepare('DELETE FROM submissions WHERE team_id = ?').run(team.id);
      db.prepare('DELETE FROM user_teams WHERE team_id = ?').run(team.id);
      db.prepare('DELETE FROM teams WHERE id = ?').run(team.id);
      audit(db, req.user.id, 'team.deleted', 'team', team.id, { name: team.name });
    });
    res.json({ ok: true });
  });

  // Team page: everyone in the team (any status), drafts kept for the Admin, and its Team Leads.
  r.get('/teams/:id', admin, (req, res) => {
    const ev = requireEvent(db);
    const team = teamForUser(db, ev.id, req.user, intParam(req.params.id));
    const people = db.prepare(`SELECT a.id, a.name, a.company, a.position, a.job_description, a.work_period, a.shirt_size, a.zone_id,
        a.removed, a.reviewed_at, a.walkup_reason, s.kind AS submission_kind, s.status AS submission_status, s.id AS submission_id,
        COALESCE(NULLIF(u.name, ''), u.email) AS added_by,
        CASE WHEN ${VISIBLE_SQL} THEN 1 ELSE 0 END AS visible
      FROM attendees a LEFT JOIN submissions s ON s.id = a.submission_id LEFT JOIN users u ON u.id = a.created_by
      WHERE a.team_id = ? ORDER BY a.name`).all(team.id);
    const drafts = db.prepare(`SELECT d.id, d.data, d.updated_at, COALESCE(NULLIF(u.name, ''), u.email) AS created_by
      FROM entry_drafts d JOIN users u ON u.id = d.created_by WHERE d.team_id = ? ORDER BY d.updated_at DESC`).all(team.id)
      .map((d) => ({ ...d, data: JSON.parse(d.data) }));
    const leads = db.prepare(`SELECT u.id, u.email, u.name, u.active FROM user_teams ut JOIN users u ON u.id = ut.user_id WHERE ut.team_id = ?`).all(team.id);
    const group = db.prepare('SELECT name FROM groups WHERE id = ?').get(team.group_id);
    res.json({ team: { ...team, group_name: group?.name }, people, drafts, leads });
  });

  // Quick-clear a column for the whole team or selected people (F35). Logged; reversible by editing or re-upload.
  r.post('/teams/:id/clear-column', admin, (req, res) => {
    const ev = requireEvent(db);
    const team = teamForUser(db, ev.id, req.user, intParam(req.params.id));
    const column = req.body?.column;
    if (!CLEARABLE[column]) throw new HttpError(400, 'This column cannot be cleared');
    const ids = Array.isArray(req.body?.attendeeIds) ? req.body.attendeeIds.map(Number).filter(Number.isInteger) : null;
    if (ids && !ids.length) throw new HttpError(400, 'Select at least one person');
    const where = ids ? `AND id IN (${ids.map(() => '?').join(',')})` : '';
    const cleared = tx(db, () => {
      const n = Number(db.prepare(`UPDATE attendees SET ${column} = '', updated_at = ? WHERE team_id = ? AND ${column} != '' ${where}`)
        .run(nowISO(), team.id, ...(ids || [])).changes);
      audit(db, req.user.id, 'column.cleared', 'team', team.id, { team: team.name, column: CLEARABLE[column], scope: ids ? `${ids.length} selected` : 'whole team', cleared: n });
      return n;
    });
    res.json({ cleared });
  });

  // ---------- Individual entry (F27, F28, F33, F34, F41) ----------

  // Companies already in a team, offered as suggestions on the Add person form.
  r.get('/teams/:id/companies', lead, (req, res) => {
    const ev = requireEvent(db);
    const team = teamForUser(db, ev.id, req.user, intParam(req.params.id));
    res.json(db.prepare(`SELECT company, COUNT(*) AS n FROM attendees WHERE team_id = ? AND company != '' GROUP BY company ORDER BY n DESC, company LIMIT 50`)
      .all(team.id).map((r) => r.company));
  });

  // Duplicate check while typing: within the team and across every submission.
  r.get('/entries/duplicates', lead, (req, res) => {
    const ev = requireEvent(db);
    const matches = duplicatesOf(db, ev.id, nameKey(req.query.name), { excludeAttendeeId: Number(req.query.exclude) || null });
    res.json(matches.map((m) => ({ name: m.name, team: m.team, company: m.company, position: m.position })));
  });

  function createPerson(team, entry, user, zone, createdBy = user.id) {
    const sub = teamSubmission(db, team);
    const now = nowISO();
    const info = db.prepare(`INSERT INTO attendees (event_id, submission_id, group_id, team_id, company, name, name_key, position,
        job_description, work_period, shirt_size, zone_id, created_by, reviewed_at, source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'form')`)
      .run(team.event_id, sub.id, team.group_id, team.id, entry.company, entry.name, nameKey(entry.name), entry.position,
        entry.jobDescription, entry.workPeriod, entry.shirtSize, zone?.id ?? null, createdBy, zone ? now : null);
    const id = Number(info.lastInsertRowid);
    const av = db.prepare('INSERT INTO availability (attendee_id, day_id, available) VALUES (?,?,?)');
    for (const [dayId, v] of Object.entries(entry.availability)) av.run(id, Number(dayId), v ? 1 : 0);
    db.prepare('UPDATE submissions SET updated_at = ? WHERE id = ?').run(now, sub.id);
    const dups = duplicatesOf(db, team.event_id, nameKey(entry.name), { excludeAttendeeId: id });
    audit(db, user.id, 'entry.submitted', 'attendee', id, { name: entry.name, team: team.name, company: entry.company, possibleDuplicates: dups.length || undefined });
    if (zone) audit(db, user.id, 'attendee.zoned_override', 'attendee', id, { name: entry.name, team: team.name, toZoneId: zone.id, toZone: zone.number });
    return id;
  }

  function zoneFor(ev, user, zoneId) {
    if (!zoneId) return null;
    if (user.role !== 'admin') throw new HttpError(403, 'Only an Admin can assign a zone at entry');
    const zone = db.prepare(`SELECT * FROM zones WHERE id = ? AND event_id = ? AND status = 'active'`).get(Number(zoneId), ev.id);
    if (!zone) throw new HttpError(400, 'Pick an active zone');
    return zone;
  }

  // Add a person: save as a draft or submit for review.
  r.post('/entries', lead, (req, res) => {
    const ev = requireEvent(db);
    const b = req.body || {};
    const team = teamForUser(db, ev.id, req.user, b.teamId, { write: true });
    const draft = b.action === 'draft';
    const entry = readEntry(db, ev, team, req.user, b.data, { draft });
    if (draft) {
      if (b.zoneId) throw new HttpError(400, 'Zones are set when submitting, not on drafts');
      const id = tx(db, () => {
        const info = db.prepare('INSERT INTO entry_drafts (event_id, team_id, data, created_by) VALUES (?,?,?,?)')
          .run(ev.id, team.id, JSON.stringify(entry), req.user.id);
        audit(db, req.user.id, 'entry.draft_saved', 'team', team.id, { name: entry.name, team: team.name });
        return Number(info.lastInsertRowid);
      });
      return res.json({ draftId: id });
    }
    const zone = zoneFor(ev, req.user, b.zoneId);
    const id = tx(db, () => createPerson(team, entry, req.user, zone));
    res.json({ attendeeId: id });
  });

  function loadDraft(ev, user, id) {
    const d = db.prepare('SELECT * FROM entry_drafts WHERE id = ? AND event_id = ?').get(id, ev.id);
    if (!d) throw new HttpError(404, 'Draft not found');
    if (user.role !== 'admin') {
      teamForUser(db, ev.id, user, d.team_id); // drafts for teams no longer assigned stay with the Admin
      if (d.created_by !== user.id) throw new HttpError(404, 'Draft not found');
    }
    return d;
  }

  r.get('/entries/drafts/:id', lead, (req, res) => {
    const ev = requireEvent(db);
    const d = loadDraft(ev, req.user, intParam(req.params.id));
    res.json({ id: d.id, teamId: d.team_id, data: JSON.parse(d.data) });
  });

  // Update a draft, or submit it (action: 'submit').
  r.put('/entries/drafts/:id', lead, (req, res) => {
    const ev = requireEvent(db);
    const d = loadDraft(ev, req.user, intParam(req.params.id));
    const b = req.body || {};
    const team = teamForUser(db, ev.id, req.user, b.teamId ?? d.team_id, { write: true });
    const submit = b.action === 'submit';
    const entry = readEntry(db, ev, team, req.user, b.data, { draft: !submit });
    if (!submit) {
      db.prepare('UPDATE entry_drafts SET team_id = ?, data = ?, updated_at = ? WHERE id = ?').run(team.id, JSON.stringify(entry), nowISO(), d.id);
      audit(db, req.user.id, 'entry.draft_saved', 'team', team.id, { name: entry.name, team: team.name });
      return res.json({ draftId: d.id });
    }
    const zone = zoneFor(ev, req.user, b.zoneId);
    const id = tx(db, () => {
      db.prepare('DELETE FROM entry_drafts WHERE id = ?').run(d.id);
      return createPerson(team, entry, req.user, zone, d.created_by); // keeps the author as "added by"
    });
    res.json({ attendeeId: id });
  });

  r.delete('/entries/drafts/:id', lead, (req, res) => {
    const ev = requireEvent(db);
    const d = loadDraft(ev, req.user, intParam(req.params.id));
    db.prepare('DELETE FROM entry_drafts WHERE id = ?').run(d.id);
    audit(db, req.user.id, 'entry.draft_deleted', 'team', d.team_id, { name: JSON.parse(d.data).name });
    res.json({ ok: true });
  });

  // A submitted person can be edited or withdrawn by its author until the Reviewer acts on it.
  function loadPerson(ev, user, id, { forChange }) {
    const a = db.prepare('SELECT * FROM attendees WHERE id = ? AND event_id = ?').get(id, ev.id);
    if (!a) throw new HttpError(404, 'Person not found');
    if (user.role !== 'admin') {
      teamForUser(db, ev.id, user, a.team_id);
      if (a.created_by !== user.id) throw new HttpError(404, 'Person not found');
      if (forChange && a.reviewed_at) {
        throw new HttpError(409, 'The Reviewer has already acted on this person. Ask the Reviewer or Admin to change it.');
      }
    }
    return a;
  }

  r.get('/entries/people/:id', lead, (req, res) => {
    const ev = requireEvent(db);
    const a = loadPerson(ev, req.user, intParam(req.params.id), { forChange: false });
    const availability = {};
    for (const x of db.prepare('SELECT day_id, available FROM availability WHERE attendee_id = ?').all(a.id)) availability[x.day_id] = !!x.available;
    res.json({
      id: a.id, teamId: a.team_id, reviewed: !!a.reviewed_at, zoneId: a.zone_id,
      data: { name: a.name, company: a.company, position: a.position, jobDescription: a.job_description, workPeriod: a.work_period, shirtSize: a.shirt_size, availability },
    });
  });

  // Edit a person. Team Leads: own, unreviewed entries. Admin: anyone, any time (logged).
  r.put('/entries/people/:id', lead, (req, res) => {
    const ev = requireEvent(db);
    const a = loadPerson(ev, req.user, intParam(req.params.id), { forChange: true });
    const team = teamForUser(db, ev.id, req.user, a.team_id);
    const entry = readEntry(db, ev, team, req.user, req.body?.data, { draft: false });
    tx(db, () => {
      db.prepare(`UPDATE attendees SET company = ?, name = ?, name_key = ?, position = ?, job_description = ?, work_period = ?, shirt_size = ?, updated_at = ?
        WHERE id = ?`).run(entry.company, entry.name, nameKey(entry.name), entry.position, entry.jobDescription, entry.workPeriod, entry.shirtSize, nowISO(), a.id);
      const av = db.prepare(`INSERT INTO availability (attendee_id, day_id, available) VALUES (?,?,?)
        ON CONFLICT (attendee_id, day_id) DO UPDATE SET available = excluded.available`);
      for (const [dayId, v] of Object.entries(entry.availability)) av.run(a.id, Number(dayId), v ? 1 : 0);
      const changed = ['name', 'position', 'work_period', 'shirt_size', 'job_description', 'company']
        .filter((k) => a[k] !== { name: entry.name, position: entry.position, work_period: entry.workPeriod, shirt_size: entry.shirtSize, job_description: entry.jobDescription, company: entry.company }[k]);
      audit(db, req.user.id, 'entry.edited', 'attendee', a.id, { name: entry.name, team: team.name, changed });
    });
    res.json({ ok: true });
  });

  // Withdraw: take an unreviewed person out of review and back into the author's drafts.
  r.post('/entries/people/:id/withdraw', lead, (req, res) => {
    const ev = requireEvent(db);
    const a = loadPerson(ev, req.user, intParam(req.params.id), { forChange: true });
    if (a.reviewed_at) throw new HttpError(409, 'The Reviewer has already acted on this person.');
    if (!a.created_by) throw new HttpError(409, 'This person cannot be withdrawn. Ask the Reviewer to remove them instead.');
    const used = db.prepare(`SELECT (SELECT COUNT(*) FROM attendance WHERE attendee_id = ?) + (SELECT COUNT(*) FROM shirt_collections WHERE attendee_id = ?) AS n`).get(a.id, a.id).n;
    if (used) throw new HttpError(409, 'This person already has check-ins');
    const draftId = tx(db, () => {
      const availability = {};
      for (const x of db.prepare('SELECT day_id, available FROM availability WHERE attendee_id = ?').all(a.id)) availability[x.day_id] = !!x.available;
      const data = { name: a.name, company: a.company, position: a.position, jobDescription: a.job_description, workPeriod: a.work_period, shirtSize: a.shirt_size, availability };
      const info = db.prepare('INSERT INTO entry_drafts (event_id, team_id, data, created_by) VALUES (?,?,?,?)').run(ev.id, a.team_id, JSON.stringify(data), a.created_by);
      db.prepare('DELETE FROM availability WHERE attendee_id = ?').run(a.id);
      db.prepare('DELETE FROM attendees WHERE id = ?').run(a.id);
      audit(db, req.user.id, 'entry.withdrawn', 'attendee', a.id, { name: a.name, team_id: a.team_id });
      return Number(info.lastInsertRowid);
    });
    res.json({ draftId });
  });

  // My entries: the Team Lead's drafts, plus everyone uploaded or added to their teams by anyone (Admin included),
  // with status and the Reviewer's note once decided. Only the Team Lead's own unreviewed entries are editable.
  r.get('/entries', lead, (req, res) => {
    const ev = requireEvent(db);
    const scope = scopeSql(db, req.user, 'x');
    const drafts = db.prepare(`SELECT x.id, x.team_id, x.data, x.updated_at, t.name AS team FROM entry_drafts x JOIN teams t ON t.id = x.team_id
      WHERE x.event_id = ? AND x.created_by = ? AND ${scope.sql} ORDER BY x.updated_at DESC`).all(ev.id, req.user.id, ...scope.params)
      .map((d) => { const data = JSON.parse(d.data); return { kind: 'draft', id: d.id, teamId: d.team_id, team: d.team, name: data.name, position: data.position, status: 'draft', updatedAt: d.updated_at, editable: true }; });
    const ps = scopeSql(db, req.user, 'a');
    // Team Leads see their whole teams; an Admin calling this sees only what they entered themselves.
    const who = req.user.role === 'team_lead' ? '1=1' : 'a.created_by = ?';
    const whoParams = req.user.role === 'team_lead' ? [] : [req.user.id];
    const people = db.prepare(`SELECT a.id, a.team_id, a.name, a.company, a.position, a.removed, a.reviewed_at, a.updated_at, a.created_by,
        t.name AS team, z.number AS zone_number, a.review_note, a.review_note_at, a.source, COALESCE(NULLIF(u.name, ''), u.email) AS added_by,
        CASE WHEN ${VISIBLE_SQL} THEN 1 ELSE 0 END AS visible
      FROM attendees a JOIN teams t ON t.id = a.team_id LEFT JOIN submissions s ON s.id = a.submission_id LEFT JOIN zones z ON z.id = a.zone_id
      LEFT JOIN users u ON u.id = a.created_by
      WHERE a.event_id = ? AND a.walkup_reason IS NULL AND ${who} AND ${ps.sql} ORDER BY a.updated_at DESC, a.id DESC`).all(ev.id, ...whoParams, ...ps.params)
      .map((a) => ({ kind: 'person', id: a.id, teamId: a.team_id, team: a.team, name: a.name, company: a.company, position: a.position, status: entryStatus(a),
        uploaded: a.source === 'upload' || (!a.source && !a.created_by),
        mine: a.created_by === req.user.id, addedBy: a.created_by === req.user.id ? null : a.added_by || null,
        zone: a.visible ? a.zone_number : null, updatedAt: a.updated_at, editable: a.created_by === req.user.id && !a.reviewed_at,
        // The Reviewer's note is shared once a decision is made (approved or not approved).
        note: ['approved', 'not_approved'].includes(entryStatus(a)) && a.review_note ? { text: a.review_note, at: a.review_note_at } : null }));
    res.json([...drafts, ...people]);
  });

  // ---------- Team Lead views (F30, F31, F32) ----------

  r.get('/tl/approved', lead, (req, res) => {
    const ev = requireEvent(db);
    const scope = scopeSql(db, req.user, 'a');
    const params = [ev.id, ...scope.params];
    let extra = '';
    if (req.query.teamId) { extra += ' AND a.team_id = ?'; params.push(Number(req.query.teamId)); }
    const people = db.prepare(`SELECT a.id, a.name, a.company, a.position, a.work_period, t.name AS team, t.id AS team_id, z.number AS zone_number, z.name AS zone_name
      FROM attendees a JOIN teams t ON t.id = a.team_id LEFT JOIN submissions s ON s.id = a.submission_id JOIN zones z ON z.id = a.zone_id
      WHERE a.event_id = ? AND ${VISIBLE_SQL} AND ${scope.sql}${extra} ORDER BY t.name, a.name`).all(...params);
    const days = getDays(db, ev.id);
    const avail = new Map();
    if (people.length) {
      const rows = db.prepare(`SELECT attendee_id, day_id, available FROM availability WHERE attendee_id IN (${people.map(() => '?').join(',')})`).all(...people.map((p) => p.id));
      for (const x of rows) { if (!avail.has(x.attendee_id)) avail.set(x.attendee_id, {}); avail.get(x.attendee_id)[x.day_id] = !!x.available; }
    }
    res.json({ days, people: people.map((p) => ({ ...p, availability: avail.get(p.id) || {} })) });
  });

  // Daily status: read from the same attendance records as reconciliation, so counts always match.
  r.get('/tl/status', lead, (req, res) => {
    const ev = requireEvent(db);
    const days = getDays(db, ev.id);
    const dayId = req.query.dayId ? intParam(req.query.dayId, 'day') : defaultDay(days)?.id;
    if (!dayId) throw new HttpError(409, 'No event days are configured');
    const day = getDay(db, ev.id, dayId);
    const scope = scopeSql(db, req.user, 'a');
    const params = [day.id, ev.id, ...scope.params];
    let extra = '';
    if (req.query.teamId) { extra = ' AND a.team_id = ?'; params.push(Number(req.query.teamId)); }
    const people = db.prepare(`SELECT a.id, a.name, a.company, a.position, t.name AS team, t.id AS team_id, t.shirt_required, z.number AS zone_number,
        att.at AS attended_at, sc.at AS shirt_at
      FROM attendees a JOIN teams t ON t.id = a.team_id LEFT JOIN submissions s ON s.id = a.submission_id JOIN zones z ON z.id = a.zone_id
      LEFT JOIN attendance att ON att.attendee_id = a.id AND att.day_id = ? LEFT JOIN shirt_collections sc ON sc.attendee_id = a.id
      WHERE a.event_id = ? AND ${VISIBLE_SQL} AND ${scope.sql}${extra} ORDER BY t.name, a.name`).all(...params)
      .map((p) => ({ id: p.id, name: p.name, company: p.company, position: p.position, team: p.team, teamId: p.team_id, zone: p.zone_number,
        attendedAt: p.attended_at, shirt: !p.shirt_required ? 'no_tshirt' : p.shirt_at ? 'yes' : 'no' }));
    // Team totals use the reconciliation definitions (accredited = attendance records on the day).
    const tparams = [day.id, ev.id, ...scope.params];
    if (req.query.teamId) tparams.push(Number(req.query.teamId));
    const teams = db.prepare(`SELECT t.id, t.name,
        SUM(CASE WHEN ${VISIBLE_SQL} THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN EXISTS (SELECT 1 FROM attendance x WHERE x.attendee_id = a.id AND x.day_id = ?) THEN 1 ELSE 0 END) AS accredited
      FROM attendees a JOIN teams t ON t.id = a.team_id LEFT JOIN submissions s ON s.id = a.submission_id
      WHERE a.event_id = ? AND ${scope.sql}${extra} GROUP BY t.id ORDER BY t.name`).all(...tparams)
      .map((t) => ({ ...t, notYet: Math.max(0, t.approved - t.accredited) }));
    const dparams = [ev.id, ...scope.params];
    if (req.query.teamId) dparams.push(Number(req.query.teamId));
    const counts = new Map(db.prepare(`SELECT x.day_id, COUNT(*) AS n FROM attendance x JOIN attendees a ON a.id = x.attendee_id
      WHERE a.event_id = ? AND ${scope.sql}${extra} GROUP BY x.day_id`).all(...dparams).map((c) => [c.day_id, c.n]));
    res.json({
      day: { id: day.id, date: day.date },
      people,
      teams,
      perDay: days.map((d) => ({ id: d.id, date: d.date, accredited: counts.get(d.id) || 0 })),
    });
  });

  return r;
}
