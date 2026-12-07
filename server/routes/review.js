import { Router } from 'express';
import multer from 'multer';
import { requireRole } from '../auth.js';
import { tx } from '../db.js';
import { HttpError, audit, cleanText, intParam, nowISO, nameKey, normalizePhone, normalizeShirtSize, normalizeWorkPeriod, companyKey, SHIRT_SIZES, WORK_PERIODS } from '../util.js';
import { requireEvent, getDays, reviewStatus, submissionCounts, teamForUser } from '../model.js';
import { parseWorkbook, validateRows, previewChanges, commitImport } from '../importer.js';
import { CLEARABLE } from './teams.js';
import { buildTemplate } from '../template.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

export function zoneRoutes(db) {
  const r = Router();
  const reviewer = requireRole('reviewer');

  r.post('/zones', reviewer, (req, res) => {
    const ev = requireEvent(db);
    const b = req.body || {};
    const number = Number(b.number);
    if (!Number.isInteger(number) || number < 1 || number > ev.zone_limit) {
      throw new HttpError(400, `Zone number must be between 1 and ${ev.zone_limit}`);
    }
    const name = cleanText(b.name);
    if (!name) throw new HttpError(400, 'Zone name is required');
    try {
      const info = db.prepare(`INSERT INTO zones (event_id, number, name, code, access_definition, wristband) VALUES (?,?,?,?,?,?)`)
        .run(ev.id, number, name, cleanText(b.code), String(b.accessDefinition || '').trim(), cleanText(b.wristband));
      audit(db, req.user.id, 'zone.created', 'zone', Number(info.lastInsertRowid), { number, name });
      res.json({ id: Number(info.lastInsertRowid) });
    } catch (e) {
      if (/UNIQUE/.test(e.message)) throw new HttpError(409, `Zone ${number} already exists`);
      throw e;
    }
  });

  // Editing a zone updates it everywhere; existing assignments stay.
  r.patch('/zones/:id', reviewer, (req, res) => {
    const ev = requireEvent(db);
    const id = intParam(req.params.id);
    const z = db.prepare('SELECT * FROM zones WHERE id = ? AND event_id = ?').get(id, ev.id);
    if (!z) throw new HttpError(404, 'Zone not found');
    const b = req.body || {};
    const next = {
      name: b.name !== undefined ? cleanText(b.name) : z.name,
      code: b.code !== undefined ? cleanText(b.code) : z.code,
      access_definition: b.accessDefinition !== undefined ? String(b.accessDefinition).trim() : z.access_definition,
      wristband: b.wristband !== undefined ? cleanText(b.wristband) : z.wristband,
      status: b.status !== undefined ? b.status : z.status,
    };
    if (!next.name) throw new HttpError(400, 'Zone name is required');
    if (!['active', 'retired'].includes(next.status)) throw new HttpError(400, 'Status must be active or retired');
    db.prepare('UPDATE zones SET name = ?, code = ?, access_definition = ?, wristband = ?, status = ? WHERE id = ?')
      .run(next.name, next.code, next.access_definition, next.wristband, next.status, id);
    audit(db, req.user.id, next.status !== z.status ? `zone.${next.status === 'retired' ? 'retired' : 'reactivated'}` : 'zone.updated',
      'zone', id, { from: z, to: next });
    res.json({ ok: true });
  });

  // A zone in use cannot be deleted; retire it instead.
  r.delete('/zones/:id', reviewer, (req, res) => {
    const ev = requireEvent(db);
    const id = intParam(req.params.id);
    const z = db.prepare('SELECT * FROM zones WHERE id = ? AND event_id = ?').get(id, ev.id);
    if (!z) throw new HttpError(404, 'Zone not found');
    const used = db.prepare(`SELECT (SELECT COUNT(*) FROM attendees WHERE zone_id = ?) + (SELECT COUNT(*) FROM attendance WHERE zone_id = ?) AS n`)
      .get(id, id).n;
    if (used) throw new HttpError(409, 'This zone is in use. Retire it instead; existing assignments stay visible.');
    db.prepare('DELETE FROM zones WHERE id = ?').run(id);
    audit(db, req.user.id, 'zone.deleted', 'zone', id, { number: z.number, name: z.name });
    res.json({ ok: true });
  });

  return r;
}

export function uploadRoutes(db) {
  const r = Router();
  const admin = requireRole();
  // Admins upload to any team; Team Leads to their own teams. Every upload goes to the Reviewer.
  const uploader = requireRole('team_lead');

  function activeTeam(ev, teamId) {
    const team = db.prepare('SELECT * FROM teams WHERE id = ? AND event_id = ? AND archived = 0').get(Number(teamId), ev.id);
    if (!team) throw new HttpError(400, 'Pick an active team');
    return team;
  }

  function ownPending(ev, req) {
    const p = db.prepare('SELECT * FROM pending_uploads WHERE id = ? AND event_id = ?').get(intParam(req.params.id), ev.id);
    if (!p || (req.user.role !== 'admin' && p.created_by !== req.user.id)) throw new HttpError(404, 'Preview expired. Upload the file again.');
    return p;
  }

  function previewResponse(team, pendingId, parsed, filename) {
    const rows = validateRows(db, team.event_id, { team, rows: parsed.rows });
    const changes = previewChanges(db, team, rows);
    return {
      id: pendingId,
      filename,
      teamId: team.id,
      team: { id: team.id, name: team.name, shirtRequired: !!team.shirt_required },
      teamLead: parsed.teamLead,
      contactNumber: parsed.contactNumber,
      dayIds: parsed.dayIds,
      warnings: parsed.warnings,
      rows: rows.map((row, i) => ({ ...row, status: changes.statuses[i] })),
      existingTeam: changes.existingTeam,
    };
  }

  // Step 1: parse the file and show the preview. Nothing is saved to the attendee list yet.
  r.post('/uploads', uploader, upload.single('file'), async (req, res) => {
    const ev = requireEvent(db);
    if (!req.file) throw new HttpError(400, 'Choose an Excel file');
    const team = teamForUser(db, ev.id, req.user, intParam(req.body?.teamId, 'team'), { write: true });
    const parsed = await parseWorkbook(req.file.buffer, getDays(db, ev.id));
    if (parsed.rows.length === 0) throw new HttpError(400, 'No people found in this file');
    parsed.teamId = team.id;
    const info = db.prepare('INSERT INTO pending_uploads (event_id, group_id, filename, content, parsed, created_by) VALUES (?,?,?,?,?,?)')
      .run(ev.id, team.group_id, req.file.originalname, req.file.buffer, JSON.stringify(parsed), req.user.id);
    res.json(previewResponse(team, Number(info.lastInsertRowid), parsed, req.file.originalname));
  });

  // Re-validate an edited preview (rows fixed, team changed) without saving.
  r.post('/uploads/:id/validate', uploader, (req, res) => {
    const ev = requireEvent(db);
    const pending = ownPending(ev, req);
    const parsed = JSON.parse(pending.parsed);
    const team = teamForUser(db, ev.id, req.user, Number(req.body?.teamId) || parsed.teamId, { write: true });
    res.json(previewResponse(team, pending.id, { ...parsed, rows: req.body?.rows ?? parsed.rows }, pending.filename));
  });

  // Step 2: confirm. Each flagged row must be fixed, accepted as is, or skipped.
  r.post('/uploads/:id/confirm', uploader, (req, res) => {
    const ev = requireEvent(db);
    const pending = ownPending(ev, req);
    const parsed = JSON.parse(pending.parsed);
    const b = req.body || {};
    const team = teamForUser(db, ev.id, req.user, Number(b.teamId) || parsed.teamId, { write: true });
    const inputRows = Array.isArray(b.rows) ? b.rows : parsed.rows.map((r) => ({ ...r, decision: 'import' }));
    const kept = inputRows.filter((r) => r.decision !== 'skip');
    const validated = validateRows(db, ev.id, { team, rows: kept });
    const unresolved = [];
    validated.forEach((row, i) => {
      const accepted = kept[i].decision === 'accept';
      const blocking = row.issues.filter((x) => x.blocking);
      if (blocking.length) unresolved.push({ rowNumber: row.rowNumber, reason: `${blocking.map((x) => x.message).join('; ')}: fix or skip` });
      else if (row.issues.length && !accepted) unresolved.push({ rowNumber: row.rowNumber, reason: row.issues.map((x) => x.message).join('; ') });
    });
    if (unresolved.length) throw new HttpError(422, `${unresolved.length} row(s) still need a decision`, { unresolved });

    const result = tx(db, () => {
      const out = commitImport(db, {
        team,
        teamLead: cleanText(b.teamLead ?? parsed.teamLead),
        contactNumber: normalizePhone(b.contactNumber ?? parsed.contactNumber),
        rows: validated, dayIds: parsed.dayIds, filename: pending.filename, content: pending.content, userId: req.user.id,
      });
      out.skipped = inputRows.length - kept.length;
      // Clear-column actions made in the preview are logged once the upload is confirmed.
      for (const c of Array.isArray(b.clears) ? b.clears.slice(0, 50) : []) {
        if (!CLEARABLE[c.column]) continue;
        audit(db, req.user.id, 'column.cleared', 'submission', out.submissionId,
          { file: pending.filename, team: team.name, column: CLEARABLE[c.column], scope: cleanText(c.scope), cleared: Number(c.count) || 0 });
      }
      db.prepare('DELETE FROM pending_uploads WHERE id = ?').run(pending.id);
      return out;
    });
    res.json(result);
  });

  r.delete('/uploads/:id', uploader, (req, res) => {
    const ev = requireEvent(db);
    const pending = ownPending(ev, req);
    db.prepare('DELETE FROM pending_uploads WHERE id = ?').run(pending.id);
    res.json({ ok: true });
  });

  // Blank template with this event's day columns. With ?teamId= the team's name is printed in the header.
  r.get('/template', uploader, async (req, res) => {
    const ev = requireEvent(db);
    const team = req.query.teamId ? teamForUser(db, ev.id, req.user, Number(req.query.teamId)) : null;
    const buf = await buildTemplate({
      title: `${ev.name.toUpperCase()} ACCREDITATION`, team: team?.name || '', days: getDays(db, ev.id).map((d) => d.date),
    });
    const fname = team ? `accreditation-template-${team.name.replace(/[^\w-]+/g, '-')}.xlsx` : 'accreditation-template.xlsx';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    res.end(buf);
  });

  // Walk-ups (F22): Admin adds a person on site with a reason and zones them.
  r.post('/walkups', admin, (req, res) => {
    const ev = requireEvent(db);
    const b = req.body || {};
    const name = cleanText(b.name);
    const team = activeTeam(ev, b.teamId);
    const company = cleanText(b.company);
    const reason = cleanText(b.reason);
    if (!company) throw new HttpError(400, 'Company is required');
    const shirt = team.shirt_required ? normalizeShirtSize(b.shirtSize) : '';
    if (!name || !reason) throw new HttpError(400, 'Name and reason are required');
    if (team.shirt_required && !shirt) throw new HttpError(400, `Shirt size must be one of ${SHIRT_SIZES.join(', ')}`);
    const zone = db.prepare(`SELECT * FROM zones WHERE id = ? AND event_id = ? AND status = 'active'`).get(Number(b.zoneId), ev.id);
    if (!zone) throw new HttpError(400, 'Pick an active zone');
    const id = tx(db, () => {
      const info = db.prepare(`INSERT INTO attendees (event_id, submission_id, group_id, team_id, company, name, name_key, position, job_description,
          work_period, shirt_size, zone_id, walkup_reason, created_by, reviewed_at, source) VALUES (?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?, 'form')`)
        .run(ev.id, team.group_id, team.id, company, name, nameKey(name), cleanText(b.position), cleanText(b.jobDescription),
          'Before & During Event', shirt, zone.id, reason, req.user.id, nowISO());
      const aid = Number(info.lastInsertRowid);
      audit(db, req.user.id, 'walkup.added', 'attendee', aid, { name, company, team: team.name, reason, zone: zone.number });
      return aid;
    });
    res.json({ id });
  });

  return r;
}

export function submissionRoutes(db) {
  const r = Router();
  const reviewer = requireRole('reviewer');

  // Review queue: submissions with progress counts.
  r.get('/submissions', reviewer, (_req, res) => {
    const ev = requireEvent(db);
    const rows = db.prepare(`SELECT s.id, s.company, t.name AS team_name, t.id AS team_id, s.team_lead, s.contact_number, s.status, s.created_at, s.updated_at, s.published_at,
        g.name AS group_name, g.id AS group_id,
        COUNT(a.id) AS total,
        COALESCE(SUM(CASE WHEN a.removed = 0 AND a.zone_id IS NOT NULL THEN 1 ELSE 0 END),0) AS zoned,
        COALESCE(SUM(CASE WHEN a.removed = 1 THEN 1 ELSE 0 END),0) AS removed,
        COALESCE(SUM(CASE WHEN a.removed = 0 AND a.zone_id IS NULL THEN 1 ELSE 0 END),0) AS pending,
        COALESCE(SUM(CASE WHEN a.import_flag IS NOT NULL THEN 1 ELSE 0 END),0) AS flagged,
        COUNT(DISTINCT a.company) AS companies,
        (SELECT group_concat(COALESCE(NULLIF(u.name, ''), u.email), ', ') FROM user_teams ut JOIN users u ON u.id = ut.user_id
           WHERE ut.team_id = s.team_id AND u.active = 1) AS team_leads
      FROM submissions s JOIN groups g ON g.id = s.group_id LEFT JOIN teams t ON t.id = s.team_id
      LEFT JOIN attendees a ON a.submission_id = s.id
      WHERE s.event_id = ? GROUP BY s.id HAVING COUNT(a.id) > 0
      ORDER BY pending = 0, s.status = 'published', team_name`).all(ev.id);
    res.json(rows);
  });

  r.get('/submissions/:id', reviewer, (req, res) => {
    const ev = requireEvent(db);
    const id = intParam(req.params.id);
    const sub = db.prepare(`SELECT s.*, g.name AS group_name, t.name AS team_name FROM submissions s JOIN groups g ON g.id = s.group_id
      LEFT JOIN teams t ON t.id = s.team_id WHERE s.id = ? AND s.event_id = ?`).get(id, ev.id);
    if (!sub) throw new HttpError(404, 'Submission not found');
    const attendees = db.prepare(`SELECT a.id, a.name, a.company, a.source, a.position, a.job_description, a.work_period, a.shirt_size, a.zone_id,
        a.removed, a.removed_at, a.import_flag, a.import_issues, a.name_key, a.team_id, a.review_note, a.review_note_at, t.name AS team, t.shirt_required,
        COALESCE(NULLIF(u.name, ''), u.email) AS added_by,
        (SELECT group_concat(COALESCE(ot.name, '—') || ' · ' || o.company, '|') FROM attendees o LEFT JOIN teams ot ON ot.id = o.team_id
           WHERE o.event_id = a.event_id AND o.name_key = a.name_key AND o.id != a.id AND o.removed = 0
           AND (o.team_id IS NOT a.team_id OR lower(o.company) != lower(a.company))) AS also_in,
        (SELECT COUNT(*) FROM attendees d WHERE d.team_id = a.team_id AND d.name_key = a.name_key AND lower(d.company) = lower(a.company)
           AND d.id != a.id) AS same_name
      FROM attendees a LEFT JOIN teams t ON t.id = a.team_id LEFT JOIN users u ON u.id = a.created_by
      WHERE a.submission_id = ? ORDER BY a.id`).all(id);
    const avail = db.prepare(`SELECT av.attendee_id, av.day_id, av.available FROM availability av
      JOIN attendees a ON a.id = av.attendee_id WHERE a.submission_id = ?`).all(id);
    const byAtt = new Map();
    for (const a of avail) {
      if (!byAtt.has(a.attendee_id)) byAtt.set(a.attendee_id, {});
      byAtt.get(a.attendee_id)[a.day_id] = !!a.available;
    }
    const files = db.prepare(`SELECT f.id, f.filename, f.uploaded_at, f.summary, u.email AS uploaded_by FROM submission_files f
      LEFT JOIN users u ON u.id = f.uploaded_by WHERE f.submission_id = ? ORDER BY f.id DESC`).all(id)
      .map((f) => ({ ...f, summary: f.summary ? JSON.parse(f.summary) : null }));
    res.json({
      submission: sub,
      counts: submissionCounts(db, id),
      attendees: attendees.map((a) => ({
        ...a,
        status: reviewStatus(a),
        availability: byAtt.get(a.id) || {},
        import_issues: a.import_issues ? JSON.parse(a.import_issues) : [],
        also_in: a.also_in ? [...new Set(a.also_in.split('|'))] : [],
      })),
      files,
    });
  });

  r.get('/submissions/:id/files/:fileId', reviewer, (req, res) => {
    const f = db.prepare('SELECT * FROM submission_files WHERE id = ? AND submission_id = ?')
      .get(intParam(req.params.fileId), intParam(req.params.id));
    if (!f) throw new HttpError(404, 'File not found');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename.replace(/[^\w.\- ]/g, '_')}"`);
    res.end(Buffer.from(f.content));
  });

  // Publishing is blocked while anyone is Pending (F12).
  r.post('/submissions/:id/publish', reviewer, (req, res) => {
    const ev = requireEvent(db);
    const id = intParam(req.params.id);
    const sub = db.prepare('SELECT * FROM submissions WHERE id = ? AND event_id = ?').get(id, ev.id);
    if (!sub) throw new HttpError(404, 'Submission not found');
    const counts = submissionCounts(db, id);
    if (counts.pending > 0) {
      throw new HttpError(409, `${counts.pending} ${counts.pending === 1 ? 'person is' : 'people are'} still Pending. Assign a zone or remove them first.`, { pending: counts.pending });
    }
    if (sub.status === 'published') throw new HttpError(409, 'Already published');
    db.prepare(`UPDATE submissions SET status = 'published', published_at = ?, published_by = ?, updated_at = ? WHERE id = ?`)
      .run(nowISO(), req.user.id, nowISO(), id);
    audit(db, req.user.id, 'submission.published', 'submission', id, { company: sub.company, ...counts });
    res.json({ ok: true, counts });
  });

  // Zone, remove, restore — one person or many at once (F8–F10). Changes after publishing apply immediately.
  // Reviewer edits work period, availability days or the note on one person. Applies immediately and is logged.
  r.patch('/attendees/:id/review', reviewer, (req, res) => {
    const ev = requireEvent(db);
    const a = db.prepare('SELECT * FROM attendees WHERE id = ? AND event_id = ?').get(intParam(req.params.id), ev.id);
    if (!a) throw new HttpError(404, 'Person not found');
    const b = req.body || {};
    const now = nowISO();
    const out = tx(db, () => {
      const changes = {};
      if (b.workPeriod !== undefined) {
        const wp = normalizeWorkPeriod(b.workPeriod);
        if (!wp) throw new HttpError(400, `Work period must be ${WORK_PERIODS.join(' or ')}`);
        if (wp !== a.work_period) {
          db.prepare('UPDATE attendees SET work_period = ?, updated_at = ? WHERE id = ?').run(wp, now, a.id);
          audit(db, req.user.id, 'attendee.work_period_changed', 'attendee', a.id, { name: a.name, from: a.work_period, to: wp });
          changes.workPeriod = wp;
        }
      }
      if (b.availability && typeof b.availability === 'object') {
        const days = getDays(db, ev.id);
        const before = new Map(db.prepare('SELECT day_id, available FROM availability WHERE attendee_id = ?').all(a.id).map((x) => [x.day_id, !!x.available]));
        const set = db.prepare(`INSERT INTO availability (attendee_id, day_id, available) VALUES (?,?,?)
          ON CONFLICT (attendee_id, day_id) DO UPDATE SET available = excluded.available`);
        const changed = [];
        for (const d of days) {
          if (!(String(d.id) in b.availability)) continue;
          const v = !!b.availability[d.id];
          if ((before.get(d.id) ?? null) === v) continue;
          set.run(a.id, d.id, v ? 1 : 0);
          changed.push(`${d.date}: ${v ? 'Yes' : 'No'}`);
        }
        if (changed.length) {
          db.prepare('UPDATE attendees SET updated_at = ? WHERE id = ?').run(now, a.id);
          audit(db, req.user.id, 'attendee.availability_changed', 'attendee', a.id, { name: a.name, days: changed });
          changes.availability = changed;
        }
      }
      if (b.note !== undefined) {
        const note = String(b.note || '').trim().slice(0, 1000);
        if (note !== (a.review_note || '')) {
          db.prepare('UPDATE attendees SET review_note = ?, review_note_at = ?, review_note_by = ? WHERE id = ?')
            .run(note || null, note ? now : null, note ? req.user.id : null, a.id);
          audit(db, req.user.id, note ? 'attendee.note_saved' : 'attendee.note_cleared', 'attendee', a.id, { name: a.name, note: note || undefined });
          changes.note = note;
        }
      }
      return changes;
    });
    res.json({ ok: true, changes: out });
  });

  r.post('/attendees/bulk', reviewer, (req, res) => {
    const ev = requireEvent(db);
    const { ids, action, zoneId } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) throw new HttpError(400, 'Select at least one person');
    if (ids.length > 5000) throw new HttpError(400, 'Too many people selected');
    if (!['zone', 'remove', 'restore', 'clear_zone', 'clear_flag'].includes(action)) throw new HttpError(400, 'Unknown action');
    let zone = null;
    if (action === 'zone') {
      zone = db.prepare(`SELECT * FROM zones WHERE id = ? AND event_id = ?`).get(Number(zoneId), ev.id);
      if (!zone) throw new HttpError(400, 'Pick a zone');
      if (zone.status !== 'active') throw new HttpError(409, 'This zone is retired and cannot be assigned');
    }
    const now = nowISO();
    const result = tx(db, () => {
      const get = db.prepare('SELECT * FROM attendees WHERE id = ? AND event_id = ?');
      let changed = 0;
      const touchedSubs = new Set();
      for (const rawId of ids) {
        const a = get.get(Number(rawId), ev.id);
        if (!a) continue;
        if (action === 'zone' && a.zone_id !== zone.id) {
          db.prepare('UPDATE attendees SET zone_id = ?, updated_at = ? WHERE id = ?').run(zone.id, now, a.id);
          audit(db, req.user.id, a.zone_id ? 'attendee.zone_changed' : 'attendee.zoned', 'attendee', a.id,
            { name: a.name, company: a.company, fromZoneId: a.zone_id, toZoneId: zone.id, toZone: zone.number });
          changed++;
        } else if (action === 'clear_zone' && a.zone_id) {
          db.prepare('UPDATE attendees SET zone_id = NULL, updated_at = ? WHERE id = ?').run(now, a.id);
          audit(db, req.user.id, 'attendee.zone_cleared', 'attendee', a.id, { name: a.name, fromZoneId: a.zone_id });
          changed++;
        } else if (action === 'remove' && !a.removed) {
          db.prepare('UPDATE attendees SET removed = 1, removed_at = ?, removed_by = ?, updated_at = ? WHERE id = ?').run(now, req.user.id, now, a.id);
          audit(db, req.user.id, 'attendee.removed', 'attendee', a.id, { name: a.name, company: a.company });
          changed++;
        } else if (action === 'restore' && a.removed) {
          db.prepare('UPDATE attendees SET removed = 0, removed_at = NULL, removed_by = NULL, updated_at = ? WHERE id = ?').run(now, a.id);
          audit(db, req.user.id, 'attendee.restored', 'attendee', a.id, { name: a.name, company: a.company });
          changed++;
        } else if (action === 'clear_flag' && a.import_flag) {
          db.prepare('UPDATE attendees SET import_flag = NULL WHERE id = ?').run(a.id);
          changed++;
        } else continue;
        // The first Reviewer action locks the entry for its Team Lead.
        if (action !== 'clear_flag' && !a.reviewed_at) db.prepare('UPDATE attendees SET reviewed_at = ? WHERE id = ?').run(now, a.id);
        if (a.submission_id) touchedSubs.add(a.submission_id);
      }
      // First review action moves a submission from Uploaded to In review.
      for (const sid of touchedSubs) {
        db.prepare(`UPDATE submissions SET status = 'in_review', updated_at = ? WHERE id = ? AND status = 'uploaded'`).run(now, sid);
      }
      return { changed };
    });
    res.json(result);
  });

  return r;
}
