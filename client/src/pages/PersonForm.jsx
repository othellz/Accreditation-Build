import { useEffect, useMemo, useRef, useState } from 'react';
import { get } from '../api.js';
import { useSession } from '../App.jsx';
import { ErrorNote } from '../ui.jsx';
import { fmtDate } from '../format.js';

const SIZES = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL'];
const PERIODS = ['Before Event Only', 'Before & During Event'];

export const emptyEntry = (days) => ({
  name: '', company: '', position: '', jobDescription: '', workPeriod: '', shirtSize: '',
  availability: Object.fromEntries(days.map((d) => [d.id, false])),
});

/**
 * One person, same fields as a row of the bulk template.
 * `mode`: 'new' (draft or submit), 'draft' (editing a draft), 'person' (editing a submitted person).
 */
export default function PersonForm({ mode, teamId: initialTeam, data: initial, zoneId: initialZone, attendeeId, onSubmit, busy, error }) {
  const { user, event } = useSession();
  const isAdmin = user.role === 'admin';
  const [companies, setCompanies] = useState([]);
  const teams = event.teams.filter((t) => !t.archived || t.id === Number(initialTeam));
  const [teamId, setTeamId] = useState(initialTeam || (teams.length === 1 ? teams[0].id : ''));
  const [f, setF] = useState(() => ({ ...emptyEntry(event.days), ...(initial || {}) }));
  const [zoneId, setZoneId] = useState(initialZone || '');
  const [dups, setDups] = useState([]);
  const [dupAck, setDupAck] = useState(false);
  const nameRef = useRef(null);
  const team = teams.find((t) => t.id === Number(teamId));
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  // Companies already in this team, offered as suggestions (people in a team can come from several companies).
  useEffect(() => {
    if (!team) { setCompanies([]); return; }
    get(`/teams/${team.id}/companies`).then(setCompanies).catch(() => setCompanies([]));
  }, [team?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reset when a different record is loaded.
  useEffect(() => { setF({ ...emptyEntry(event.days), ...(initial || {}) }); setTeamId(initialTeam || (teams.length === 1 ? teams[0].id : '')); }, [initial, initialTeam]); // eslint-disable-line react-hooks/exhaustive-deps

  // Duplicate check while typing: within the team and across all submissions.
  useEffect(() => {
    const name = f.name.trim();
    setDupAck(false);
    if (name.length < 3) { setDups([]); return; }
    const t = setTimeout(() => {
      get(`/entries/duplicates?name=${encodeURIComponent(name)}${attendeeId ? `&exclude=${attendeeId}` : ''}`).then(setDups).catch(() => {});
    }, 300);
    return () => clearTimeout(t);
  }, [f.name, attendeeId]);

  const allDays = event.days.every((d) => f.availability[d.id]);
  const toggleDay = (id) => setF({ ...f, availability: { ...f.availability, [id]: !f.availability[id] } });
  const setAllDays = (v) => setF({ ...f, availability: Object.fromEntries(event.days.map((d) => [d.id, v])) });

  const missing = useMemo(() => {
    const m = [];
    if (!team) m.push('team');
    if (!f.name.trim()) m.push('name');
    if (!f.company.trim()) m.push('company');
    if (!f.workPeriod) m.push('work period');
    if (team?.shirt_required && !f.shirtSize) m.push('T-shirt size');
    return m;
  }, [team, f]);

  const send = (action) => {
    const data = { ...f };
    if (!team?.shirt_required) data.shirtSize = '';
    onSubmit({ action, teamId: Number(teamId), data, zoneId: zoneId ? Number(zoneId) : undefined }, () => {
      // After a successful new entry: keep the team, clear the person.
      setF({ ...emptyEntry(event.days), company: data.company }); // keep the company for the next person
      setZoneId('');
      setDups([]);
      nameRef.current?.focus();
    });
  };

  const needsDupAck = dups.length > 0 && !dupAck;

  return (
    <form className="person-form" onSubmit={(e) => { e.preventDefault(); send(mode === 'person' ? 'save' : 'submit'); }}>
      <section className="pf-section">
        {teams.length === 1 || mode === 'person' ? (
          <div className="pf-team">
            <span className="muted small">Team</span>
            <b>{team?.name || '—'}</b>
            <span className="muted small">{team ? team.group_name : ''}</span>
          </div>
        ) : (
          <label>Team
            <select value={teamId} onChange={(e) => setTeamId(e.target.value)} required>
              <option value="">Choose a team…</option>
              {teams.map((t) => <option key={t.id} value={t.id}>{t.name} · {t.group_name}</option>)}
            </select>
          </label>
        )}
      </section>

      <section className="pf-section">
        <label>Full name
          <input ref={nameRef} value={f.name} onChange={set('name')} required autoFocus={mode === 'new'} autoComplete="off" />
        </label>
        {dups.length > 0 && (
          <div className="note note-warn small">
            <b>Possible duplicate.</b> Already listed:
            <ul className="dup-list">{dups.map((d, i) => <li key={i}>{d.name}{d.position ? `, ${d.position}` : ''} — {d.team || 'no team'} · {d.company}</li>)}</ul>
            {!dupAck ? (
              <div className="row gap-sm">
                <button type="button" className="btn btn-sm" onClick={() => setDupAck(true)}>It's a different person — continue</button>
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => { setF({ ...f, name: '' }); nameRef.current?.focus(); }}>Cancel</button>
              </div>
            ) : <div>Continuing. The Reviewer will see the duplicate flag.</div>}
          </div>
        )}
        <label>Company
          <input value={f.company} onChange={set('company')} list="team-companies" required autoComplete="off" placeholder="The company this person works for" />
          <datalist id="team-companies">{companies.map((c) => <option key={c} value={c} />)}</datalist>
          {companies.length > 0 && <span className="hint">Pick one already in this team, or type a new company.</span>}
        </label>
        <label>Position<input value={f.position} onChange={set('position')} placeholder="e.g. Stage Manager" /></label>
        <label>Event job description
          <textarea rows={2} value={f.jobDescription} onChange={set('jobDescription')} placeholder="What they will do at the event, in plain words" />
          <span className="hint">The Reviewer uses this to decide their zone.</span>
        </label>
      </section>

      <section className="pf-section">
        <div className="field">
          <span className="field-label">Work period</span>
          <div className="seg">
            {PERIODS.map((p) => (
              <button type="button" key={p} className={f.workPeriod === p ? 'on' : ''} onClick={() => setF({ ...f, workPeriod: p })} aria-pressed={f.workPeriod === p}>{p}</button>
            ))}
          </div>
        </div>
        {team && (team.shirt_required ? (
          <div className="field">
            <span className="field-label">T-shirt size</span>
            <div className="seg seg-sizes">
              {SIZES.map((s) => (
                <button type="button" key={s} className={f.shirtSize === s ? 'on' : ''} onClick={() => setF({ ...f, shirtSize: s })} aria-pressed={f.shirtSize === s}>{s}</button>
              ))}
            </div>
          </div>
        ) : <div className="note small">No T-shirt — team {team.name} does not receive shirts.</div>)}
        <div className="field">
          <div className="row gap-sm wrap">
            <span className="field-label grow">Available on</span>
            <label className="check small"><input type="checkbox" checked={allDays} onChange={(e) => setAllDays(e.target.checked)} /> Select all days</label>
          </div>
          <div className="day-toggles">
            {event.days.map((d) => (
              <button type="button" key={d.id} className={f.availability[d.id] ? 'on' : ''} onClick={() => toggleDay(d.id)} aria-pressed={!!f.availability[d.id]}>
                {fmtDate(d.date)}
              </button>
            ))}
          </div>
        </div>
        {isAdmin && mode !== 'person' && (
          <label>Zone (optional)
            <select value={zoneId} onChange={(e) => setZoneId(e.target.value)}>
              <option value="">Leave for the Reviewer (Pending)</option>
              {event.zones.filter((z) => z.status === 'active').map((z) => <option key={z.id} value={z.id} title={z.access_definition}>Zone {z.number} · {z.name}</option>)}
            </select>
            {zoneId && <span className="hint text-warn">The person is zoned now. This is logged as an Admin override.</span>}
          </label>
        )}
      </section>

      <ErrorNote error={error} />
      <div className="pf-actions">
        {missing.length > 0 && <span className="muted small grow">Still needed: {missing.join(', ')}</span>}
        {mode !== 'person' && (
          <button type="button" className="btn" disabled={busy || !team || !f.name.trim() || needsDupAck} onClick={() => send('draft')}>Save draft</button>
        )}
        <button className="btn btn-primary" disabled={busy || missing.length > 0 || needsDupAck}>
          {mode === 'person' ? 'Save changes' : 'Submit for review'}
        </button>
      </div>
    </form>
  );
}
