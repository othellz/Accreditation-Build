import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { get, post, patch, put, del } from '../api.js';
import { useSession } from '../App.jsx';
import { useLoad, useToast, Modal, ErrorNote, Badge, Empty } from '../ui.jsx';
import { fmtDateTime } from '../format.js';
import { TeamForm } from './Teams.jsx';

const COLUMNS = { shirt_size: 'T-shirt size', position: 'Position', job_description: 'Event job description', work_period: 'Work period' };

function statusOf(p) {
  if (p.removed) return ['Removed', 'muted'];
  if (p.visible) return ['Approved', 'ok'];
  if (p.zone_id) return ['Zoned · not published', 'info'];
  return ['Pending', 'warn'];
}

export default function TeamDetail() {
  const { id } = useParams();
  const { event, reloadEvent } = useSession();
  const toast = useToast();
  const navigate = useNavigate();
  const { data, error, reload } = useLoad(() => get(`/teams/${id}`), [id]);
  const [selected, setSelected] = useState(new Set());
  const [q, setQ] = useState('');
  const [clearing, setClearing] = useState(null);
  const [editing, setEditing] = useState(false);
  const zones = useMemo(() => new Map(event.zones.map((z) => [z.id, z])), [event.zones]);

  if (error) return <div className="page"><ErrorNote error={error} /></div>;
  if (!data) return <div className="page muted">Loading…</div>;
  const { team, people, drafts, leads } = data;
  const shown = people.filter((p) => !q || `${p.name} ${p.position}`.toLowerCase().includes(q.toLowerCase()));
  const back = `/teams/${id}`;

  const update = async (body, msg) => {
    try { const r = await patch(`/teams/${id}`, body); toast(typeof msg === 'function' ? msg(r) : msg); reload(); reloadEvent(); } catch (e) { toast(e.message, 'error'); }
  };
  const toggleShirt = () => {
    const withSize = people.filter((p) => p.shirt_size).length;
    if (team.shirt_required && withSize && !window.confirm(`Turn off T-shirts for ${team.name}? This clears ${withSize} shirt sizes and leaves the team out of shirt counts.`)) return;
    update({ shirtRequired: !team.shirt_required }, (r) => team.shirt_required ? `No T-shirt${r.cleared ? ` — ${r.cleared} sizes cleared` : ''}` : 'T-shirts on. Enter sizes again.');
  };
  const remove = async () => {
    if (!window.confirm(`Delete team ${team.name}?`)) return;
    try { await del(`/teams/${id}`); await reloadEvent(); navigate('/teams'); } catch (e) { toast(e.message, 'error'); }
  };
  const submitDraft = async (d) => {
    try { await put(`/entries/drafts/${d.id}`, { action: 'submit', teamId: team.id, data: d.data }); toast(`${d.data.name} submitted`); reload(); } catch (e) { toast(e.message, 'error'); }
  };
  const deleteDraft = async (d) => {
    if (!window.confirm(`Delete the draft for ${d.data.name}?`)) return;
    try { await del(`/entries/drafts/${d.id}`); toast('Draft deleted'); reload(); } catch (e) { toast(e.message, 'error'); }
  };
  const toggle = (pid) => { const n = new Set(selected); n.has(pid) ? n.delete(pid) : n.add(pid); setSelected(n); };
  const allSel = shown.length > 0 && shown.every((p) => selected.has(p.id));

  return (
    <div className="page page-wide">
      <div className="crumbs"><Link to="/teams">← Teams</Link></div>
      <div className="page-head">
        <div>
          <h1>{team.name} {team.archived ? <Badge kind="muted">Archived</Badge> : null}</h1>
          <p className="muted">{team.group_name} · {people.length} people from {new Set(people.map((p) => p.company)).size} {new Set(people.map((p) => p.company)).size === 1 ? 'company' : 'companies'}</p>
        </div>
        <div className="row gap-sm wrap">
          {!team.archived && <Link className="btn btn-primary" to={`/add?team=${team.id}&back=${back}`}>+ Add person</Link>}
          {!team.archived && <Link className="btn" to={`/upload?team=${team.id}`}>Upload file</Link>}
        </div>
      </div>

      <div className="card team-settings">
        <label className="switch">
          <input type="checkbox" checked={!!team.shirt_required} onChange={toggleShirt} disabled={!!team.archived} />
          <span>{team.shirt_required ? 'T-shirts required' : 'No T-shirt'}</span>
        </label>
        <span className="muted small grow">
          Team Leads: {leads.length ? leads.map((l) => `${l.name || l.email}${l.active ? '' : ' (deactivated)'}`).join(', ') : 'none'} · <Link to="/users">Manage in Users</Link>
        </span>
        <button className="btn btn-sm" onClick={() => setEditing(true)}>Edit</button>
        <button className="btn btn-sm btn-ghost" onClick={() => update({ archived: !team.archived }, team.archived ? 'Team restored' : 'Team archived')}>{team.archived ? 'Unarchive' : 'Archive'}</button>
        {people.length === 0 && drafts.length === 0 && <button className="btn btn-sm btn-ghost text-danger" onClick={remove}>Delete</button>}
      </div>

      {drafts.length > 0 && (
        <section className="section">
          <h2>Drafts ({drafts.length})</h2>
          <p className="muted small">Not yet sent for review. Drafts from Team Leads who no longer oversee this team stay here for you.</p>
          <div className="entry-list">
            {drafts.map((d) => (
              <div key={d.id} className="card entry-row">
                <div className="grow">
                  <div className="entry-name">{d.data.name}</div>
                  <div className="muted small">{d.data.position || 'No position'} · by {d.created_by} · {fmtDateTime(d.updated_at)}</div>
                </div>
                <div className="row gap-sm">
                  <Link className="btn btn-sm" to={`/add?draft=${d.id}&back=${back}`}>Edit</Link>
                  <button className="btn btn-sm btn-primary" onClick={() => submitDraft(d)}>Submit</button>
                  <button className="btn btn-sm btn-ghost text-danger" onClick={() => deleteDraft(d)}>Delete</button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="section">
        <div className="filters">
          <h2 className="grow" style={{ margin: 0 }}>People</h2>
          <input type="search" placeholder="Search name or position" value={q} onChange={(e) => setQ(e.target.value)} />
          <select value="" onChange={(e) => e.target.value && setClearing(e.target.value)} aria-label="Clear a column">
            <option value="">Clear a column…</option>
            {Object.entries(COLUMNS).filter(([k]) => k !== 'shirt_size' || team.shirt_required).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </div>
        {selected.size > 0 && <div className="small muted">{selected.size} selected — Clear column applies to the selected people only. <button className="btn-link" onClick={() => setSelected(new Set())}>Clear selection</button></div>}
        {people.length === 0 ? <Empty>No one in this team yet. Add a person or upload a file.</Empty> : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th><input type="checkbox" checked={allSel} onChange={() => setSelected(allSel ? new Set() : new Set(shown.map((p) => p.id)))} aria-label="Select all" /></th>
                  <th>Name</th><th>Position</th><th>Work period</th><th>Shirt</th><th>Zone</th><th>Status</th><th>Source</th><th />
                </tr>
              </thead>
              <tbody>
                {shown.map((p) => {
                  const [sl, sk] = statusOf(p);
                  const z = zones.get(p.zone_id);
                  return (
                    <tr key={p.id} className={p.removed ? 'row-removed' : selected.has(p.id) ? 'row-selected' : ''}>
                      <td><input type="checkbox" checked={selected.has(p.id)} onChange={() => toggle(p.id)} aria-label={`Select ${p.name}`} /></td>
                      <td className="cell-name">{p.name}<div className="muted small">{p.company}</div></td>
                      <td>{p.position}</td>
                      <td className="nowrap">{p.work_period || '—'}</td>
                      <td>{team.shirt_required ? (p.shirt_size || <span className="text-warn">—</span>) : <span className="muted">No T-shirt</span>}</td>
                      <td>{z ? <span className="zone-pill">Z{z.number}</span> : '—'}</td>
                      <td><Badge kind={sk}>{sl}</Badge></td>
                      <td className="small">{p.walkup_reason ? 'Walk-up' : p.added_by ? `Added by ${p.added_by}` : 'Upload'}</td>
                      <td><Link className="btn btn-sm btn-ghost" to={`/add?person=${p.id}&back=${back}`}>Edit</Link></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {clearing && <ClearColumn team={team} people={people} selected={selected} column={clearing} onClose={() => setClearing(null)} onDone={(n) => { setClearing(null); setSelected(new Set()); toast(`${n} cells cleared`); reload(); }} />}
      {editing && <TeamForm groups={event.groups} team={{ ...team, people: people.length }} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); reload(); reloadEvent(); toast('Team saved'); }} />}
    </div>
  );
}

function ClearColumn({ team, people, selected, column, onClose, onDone }) {
  const [error, setError] = useState(null);
  const scopeIds = selected.size ? people.filter((p) => selected.has(p.id)).map((p) => p.id) : null;
  const pool = scopeIds ? people.filter((p) => selected.has(p.id)) : people;
  const count = pool.filter((p) => p[column]).length;
  const go = async () => {
    try { const r = await post(`/teams/${team.id}/clear-column`, { column, attendeeIds: scopeIds || undefined }); onDone(r.cleared); } catch (e) { setError(e); }
  };
  return (
    <Modal title={`Clear ${COLUMNS[column]}`} onClose={onClose}>
      <p>This empties <b>{count}</b> {COLUMNS[column].toLowerCase()} {count === 1 ? 'cell' : 'cells'} for <b>{scopeIds ? `${scopeIds.length} selected people` : `everyone in ${team.name}`}</b>.</p>
      <p className="muted small">The change is logged. To undo it, edit the people again or upload the file again.</p>
      <ErrorNote error={error} />
      <div className="modal-foot"><button className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-danger" disabled={!count} onClick={go}>Clear {count}</button></div>
    </Modal>
  );
}
