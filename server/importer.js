import ExcelJS from 'exceljs';
import { teamSubmission } from './model.js';
import {
  cleanText, nameKey, companyKey, normalizePhone, normalizeShirtSize, normalizeWorkPeriod,
  parseYesNo, HttpError, audit, nowISO, SHIRT_SIZES, WORK_PERIODS,
} from './util.js';

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

/** Plain value of an ExcelJS cell (rich text, formulas, hyperlinks, dates). */
function cellValue(cell) {
  let v = cell?.value;
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if ('result' in v) v = v.result;
    else if ('text' in v) v = v.text;
    else if ('error' in v) return null;
  }
  return v;
}

function cellText(cell) {
  const v = cellValue(cell);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return cleanText(v);
}

/** Recognise a day column header. Returns {month, day} | {index} | null. */
export function parseDayHeader(v) {
  if (v instanceof Date) return { month: v.getUTCMonth() + 1, day: v.getUTCDate() };
  const s = cleanText(v).toLowerCase();
  if (!s) return null;
  let m = s.match(/^day\s*(\d{1,2})$/);
  if (m) return { index: Number(m[1]) };
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return { month: Number(m[2]), day: Number(m[3]) };
  m = s.match(/(\d{1,2})(?:st|nd|rd|th)?[\s\-/.]*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/);
  if (m) return { month: MONTHS[m[2]], day: Number(m[1]) };
  m = s.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s\-/.]*(\d{1,2})/);
  if (m) return { month: MONTHS[m[1]], day: Number(m[2]) };
  m = s.match(/^(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?$/);
  if (m) return { month: Number(m[2]), day: Number(m[1]) }; // dd/mm[/yyyy]
  return null;
}

function headerField(text) {
  const t = text.toLowerCase();
  if (/^(s\/?n|no\.?|#|serial)/.test(t)) return 'sn';
  if (/^(team|department|dept\.?|unit)$/.test(t)) return 'team';
  if (/shirt|size/.test(t)) return 'shirtSize';
  if (/period/.test(t)) return 'workPeriod';
  if (/job|description|duty|duties|role/.test(t)) return 'jobDescription';
  if (/position|designation|title/.test(t)) return 'position';
  if (/name/.test(t) && !/company/.test(t)) return 'name';
  if (/company/.test(t)) return 'company';
  if (/availab/.test(t)) return 'availability';
  return null;
}

/**
 * Parse a team workbook in the Flytime template.
 * Header block (team lead, contact) sits above a table with one row per person: name, company,
 * position, job, work period, T-shirt size, then one Yes/No column per event day.
 * A file can hold people from several companies; each row carries its own company.
 */
export async function parseWorkbook(buffer, days) {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer);
  } catch {
    throw new HttpError(400, 'This file could not be read. Upload the Excel (.xlsx) template.');
  }
  const ws = wb.worksheets.find((w) => w.state !== 'hidden' && w.actualRowCount > 0) || wb.worksheets[0];
  if (!ws) throw new HttpError(400, 'The workbook has no sheets');

  const warnings = [];
  const maxScan = Math.min(ws.rowCount, 40);

  // Locate the table header row: has a Name column plus at least one other known column.
  let headerRow = null;
  for (let r = 1; r <= maxScan; r++) {
    const row = ws.getRow(r);
    const fields = [];
    row.eachCell({ includeEmpty: false }, (cell) => fields.push(headerField(cellText(cell))));
    if (fields.includes('name') && fields.some((f) => ['position', 'shirtSize', 'workPeriod', 'jobDescription'].includes(f))) {
      headerRow = r;
      break;
    }
  }
  if (!headerRow) throw new HttpError(400, 'Could not find the table header (a row with NAME and POSITION columns).');

  // Header block above the table.
  const meta = { teamLead: '', contactNumber: '' };
  const labelPatterns = [
    ['teamLead', /team\s*lead|lead\b|contact\s*person/],
    ['contactNumber', /contact|phone|tel|number|mobile/],
  ];
  for (let r = 1; r < headerRow; r++) {
    const row = ws.getRow(r);
    const cells = [];
    row.eachCell({ includeEmpty: false }, (cell, col) => cells.push({ col, text: cellText(cell) }));
    for (let i = 0; i < cells.length; i++) {
      const text = cells[i].text;
      const label = text.split(':')[0].toLowerCase();
      if (label.length > 40) continue;
      for (const [key, re] of labelPatterns) {
        if (meta[key] || !re.test(label)) continue;
        if (key === 'contactNumber' && /company/.test(label)) continue;
        const inline = text.includes(':') ? cleanText(text.slice(text.indexOf(':') + 1)) : '';
        const value = inline || (cells[i + 1] ? cells[i + 1].text : '');
        if (value) meta[key] = value;
        break;
      }
    }
  }

  // Column map.
  const cols = {};
  const dayCols = [];
  const header = ws.getRow(headerRow);
  let availabilityCol = null;
  header.eachCell({ includeEmpty: false }, (cell, col) => {
    const raw = cellValue(cell);
    const dh = parseDayHeader(raw);
    if (dh) { dayCols.push({ col, header: cellText(cell), ...dh }); return; }
    const f = headerField(cellText(cell));
    if (f === 'availability') availabilityCol = col;
    else if (f && !cols[f]) cols[f] = col;
  });

  // Day headers may sit on the row under a merged "AVAILABILITY" heading.
  let firstDataRow = headerRow + 1;
  if (dayCols.length === 0) {
    const below = ws.getRow(headerRow + 1);
    below.eachCell({ includeEmpty: false }, (cell, col) => {
      const dh = parseDayHeader(cellValue(cell));
      if (dh) dayCols.push({ col, header: cellText(cell), ...dh });
    });
    if (dayCols.length) firstDataRow = headerRow + 2;
    else if (availabilityCol) warnings.push('Found an AVAILABILITY heading but no day columns under it.');
  }

  // Map day columns to configured event days.
  const dayMap = [];
  for (const dc of dayCols) {
    let day = null;
    if (dc.index) day = days[dc.index - 1];
    else day = days.find((d) => Number(d.date.slice(5, 7)) === dc.month && Number(d.date.slice(8, 10)) === dc.day);
    if (day) dayMap.push({ col: dc.col, dayId: day.id, header: dc.header });
    else warnings.push(`Column "${dc.header}" does not match a configured event day and was ignored.`);
  }
  const missingDays = days.filter((d) => !dayMap.some((m) => m.dayId === d.id));
  if (missingDays.length && days.length) {
    warnings.push(`No availability column for: ${missingDays.map((d) => d.date).join(', ')}.`);
  }

  const rows = [];
  for (let r = firstDataRow; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const get = (f) => (cols[f] ? cellText(row.getCell(cols[f])) : '');
    const rec = {
      rowNumber: r,
      name: get('name'),
      position: get('position'),
      jobDescription: get('jobDescription'),
      workPeriod: get('workPeriod'),
      shirtSize: get('shirtSize'),
      company: get('company'),
      availability: {},
    };
    for (const m of dayMap) {
      const v = cellValue(row.getCell(m.col));
      rec.availability[m.dayId] = parseYesNo(v);
    }
    const hasContent = rec.name || rec.company || rec.position || rec.jobDescription || rec.workPeriod || rec.shirtSize;
    if (!hasContent) continue;
    rows.push(rec);
  }

  if (!cols.company) warnings.unshift('This file has no COMPANY column. Add each person\u2019s company in the preview, or use the latest template.');
  if (cols.team) warnings.push('The TEAM column is ignored: everyone in this file goes into the team you picked.');
  return {
    teamLead: cleanText(meta.teamLead),
    contactNumber: normalizePhone(meta.contactNumber),
    dayIds: dayMap.map((m) => m.dayId),
    warnings,
    rows,
  };
}

/** Key that identifies a person within a team: name + company (case, spacing and punctuation ignored). */
export const personKey = (name, company) => `${nameKey(name)}|${companyKey(company)}`;

/** Existing people with the same name elsewhere in the event, labelled "Team · Company". */
export function duplicatesOf(db, eventId, key, { excludeAttendeeId = null, excludeTeamCompany = null } = {}) {
  if (!key) return [];
  return db.prepare(`SELECT a.id, a.name, a.position, a.company, t.name AS team, a.team_id, a.zone_id, a.removed
      FROM attendees a LEFT JOIN teams t ON t.id = a.team_id
      WHERE a.event_id = ? AND a.name_key = ? AND a.removed = 0 AND (? IS NULL OR a.id != ?)
      LIMIT 6`).all(eventId, key, excludeAttendeeId, excludeAttendeeId)
    // The same person already in this team (same company) is an update, not a duplicate.
    .filter((o) => !excludeTeamCompany || !(o.team_id === excludeTeamCompany.teamId && companyKey(o.company) === excludeTeamCompany.companyKey))
    .slice(0, 5);
}

/**
 * Normalise and validate rows for one team. Issues must be fixed, accepted or skipped before import.
 * Teams that do not receive T-shirts have their sizes cleared here (the team setting always wins).
 */
export function validateRows(db, eventId, { team, rows }) {
  const seen = new Map();
  for (const r of rows) {
    const k = personKey(r.name, r.company);
    if (nameKey(r.name)) seen.set(k, (seen.get(k) || 0) + 1);
  }
  const noShirt = !team.shirt_required;
  return rows.map((r) => {
    const issues = [];
    const name = cleanText(r.name);
    const company = cleanText(r.company);
    const shirt = noShirt ? '' : normalizeShirtSize(r.shirtSize);
    const period = normalizeWorkPeriod(r.workPeriod);
    if (!name) issues.push({ code: 'missing_name', message: 'Missing name', blocking: true });
    if (!company) issues.push({ code: 'missing_company', message: 'Missing company', blocking: true });
    if (!noShirt && !shirt && !(r.shirtCleared && !cleanText(r.shirtSize))) {
      issues.push({ code: 'shirt_size', message: r.shirtSize ? `Unknown shirt size "${r.shirtSize}"` : 'Missing shirt size' });
    }
    if (!period && !(r.workPeriodCleared && !cleanText(r.workPeriod))) {
      issues.push({ code: 'work_period', message: r.workPeriod ? `Unknown work period "${r.workPeriod}"` : 'Missing work period' });
    }
    const k = nameKey(name);
    if (k && seen.get(personKey(name, company)) > 1) issues.push({ code: 'duplicate', message: 'Same name and company appear more than once in this file' });
    const others = duplicatesOf(db, eventId, k, { excludeTeamCompany: { teamId: team.id, companyKey: companyKey(company) } });
    if (others.length) {
      issues.push({ code: 'duplicate_other', message: `Also listed in ${[...new Set(others.map((o) => `${o.team || '—'} · ${o.company}`))].join(', ')}` });
    }
    const badAvail = Object.values(r.availability || {}).some((v) => v === null);
    if (badAvail) issues.push({ code: 'availability', message: 'Some day cells are not Yes/No (treated as No)' });
    return {
      ...r,
      name,
      company,
      noShirt,
      position: cleanText(r.position),
      jobDescription: cleanText(r.jobDescription),
      shirtSize: noShirt ? '' : shirt || cleanText(r.shirtSize),
      workPeriod: period || cleanText(r.workPeriod),
      issues,
    };
  });
}

/** Pair incoming rows with people already in the team by name + company (then position for namesakes). */
export function matchExisting(existing, rows) {
  const byKey = new Map();
  for (const e of existing) {
    const k = personKey(e.name, e.company);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(e);
  }
  const used = new Set();
  return rows.map((r) => {
    const candidates = (byKey.get(personKey(r.name, r.company)) || []).filter((e) => !used.has(e.id));
    if (!candidates.length) return null;
    const pk = nameKey(r.position);
    const pick = candidates.find((e) => nameKey(e.position) === pk) || candidates[0];
    used.add(pick.id);
    return pick;
  });
}

function rowDiffers(existing, row, availability) {
  if (existing.name !== row.name || existing.company !== row.company || existing.position !== row.position ||
      existing.job_description !== row.jobDescription || existing.work_period !== row.workPeriod ||
      existing.shirt_size !== row.shirtSize) return true;
  return Object.entries(row.availability || {}).some(([dayId, v]) => (availability.get(Number(dayId)) ?? null) !== (v ? 1 : 0));
}

const teamPeople = (db, teamId) => db.prepare('SELECT * FROM attendees WHERE team_id = ? AND walkup_reason IS NULL').all(teamId);

/** Summarise what confirming would change, for the preview. Uploads add to the team; nobody is removed. */
export function previewChanges(db, team, rows) {
  const existing = teamPeople(db, team.id);
  const sub = db.prepare('SELECT * FROM submissions WHERE team_id = ? ORDER BY id LIMIT 1').get(team.id);
  const availStmt = db.prepare('SELECT day_id, available FROM availability WHERE attendee_id = ?');
  const matches = matchExisting(existing, rows);
  const statuses = rows.map((r, i) => {
    const m = matches[i];
    if (!m) return 'new';
    const av = new Map(availStmt.all(m.id).map((a) => [a.day_id, a.available]));
    return rowDiffers(m, r, av) ? 'changed' : 'unchanged';
  });
  return {
    existingTeam: existing.length ? { people: existing.length, status: sub?.status ?? 'uploaded' } : null,
    statuses,
  };
}

/**
 * Save confirmed rows into a team. People already in the team (same name and company) are updated and
 * keep their zone, shirt and attendance; everyone else is added as Pending for the Reviewer.
 */
export function commitImport(db, { team, teamLead, contactNumber, rows, dayIds, filename, content, userId }) {
  const now = nowISO();
  const sub = teamSubmission(db, team);
  const existing = teamPeople(db, team.id);
  const hadPeople = existing.length > 0;
  db.prepare(`UPDATE submissions SET company = ?, team_lead = COALESCE(NULLIF(?, ''), team_lead),
      contact_number = COALESCE(NULLIF(?, ''), contact_number), updated_at = ? WHERE id = ?`)
    .run(team.name, teamLead || '', contactNumber || '', now, sub.id);

  const matches = matchExisting(existing, rows);
  const availStmt = db.prepare('SELECT day_id, available FROM availability WHERE attendee_id = ?');
  const insert = db.prepare(`INSERT INTO attendees
    (event_id, submission_id, group_id, team_id, company, name, name_key, position, job_description, work_period, shirt_size,
     import_flag, import_issues, created_by, source)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'upload')`);
  const update = db.prepare(`UPDATE attendees SET company = ?, name = ?, name_key = ?, position = ?, job_description = ?,
    work_period = ?, shirt_size = ?, import_flag = ?, import_issues = ?, updated_at = ? WHERE id = ?`);
  const setAvail = db.prepare(`INSERT INTO availability (attendee_id, day_id, available) VALUES (?,?,?)
    ON CONFLICT (attendee_id, day_id) DO UPDATE SET available = excluded.available`);

  const counts = { new: 0, changed: 0, unchanged: 0, skipped: 0 };
  rows.forEach((r, i) => {
    const issuesJson = r.issues?.length ? JSON.stringify(r.issues.map((x) => x.message)) : null;
    const m = matches[i];
    let id;
    if (m) {
      const av = new Map(availStmt.all(m.id).map((a) => [a.day_id, a.available]));
      const changed = rowDiffers(m, r, av);
      counts[changed ? 'changed' : 'unchanged']++;
      if (changed) {
        update.run(r.company, r.name, nameKey(r.name), r.position, r.jobDescription, r.workPeriod, r.shirtSize,
          'changed', issuesJson, now, m.id);
        audit(db, userId, 'attendee.updated_by_upload', 'attendee', m.id, { name: r.name, company: r.company, team: team.name });
      }
      id = m.id;
    } else {
      counts.new++;
      const info = insert.run(team.event_id, sub.id, team.group_id, team.id, r.company, r.name, nameKey(r.name), r.position,
        r.jobDescription, r.workPeriod, r.shirtSize, hadPeople ? 'new' : null, issuesJson, userId);
      id = Number(info.lastInsertRowid);
    }
    for (const dayId of dayIds) setAvail.run(id, dayId, r.availability?.[dayId] ? 1 : 0);
  });

  const summary = { ...counts, rows: rows.length, companies: [...new Set(rows.map((r) => r.company))].length };
  db.prepare('INSERT INTO submission_files (submission_id, filename, content, uploaded_by, summary) VALUES (?,?,?,?,?)')
    .run(sub.id, filename, content, userId, JSON.stringify(summary));
  audit(db, userId, hadPeople ? 'submission.added_to' : 'submission.uploaded', 'submission', sub.id, { team: team.name, filename, ...summary });
  return { submissionId: sub.id, addedToExisting: hadPeople, ...summary };
}

export { SHIRT_SIZES, WORK_PERIODS };
