import { useState } from 'react';
import { Link } from 'react-router-dom';
import { get, post, patch } from '../api.js';
import { useSession } from '../App.jsx';
import { useLoad, useToast, Modal, ErrorNote, Badge, Empty } from '../ui.jsx';

export default function Teams() {
  const { event, reloadEvent } = useSession();
  const toast = useToast();
  const { data, error, reload } = useLoad(() => get('/teams'), []);
  const [adding, setAdding] = useState(false);
  const [showArchived, setShowArchived] = useState(false);

  const toggleShirt = async (t) => {
    if (t.shirt_required && t.people > 0 &&
      !window.confirm(`Turn off T-shirts for ${t.name}? Shirt sizes for its ${t.people} people are cleared, and they are left out of shirt counts.`)) return;
    try {
      const r = await patch(`/teams/${t.id}`, { shirtRequired: !t.shirt_required });
      toast(t.shirt_required ? `${t.name}: No T-shirt${r.cleared ? ` (${r.cleared} sizes cleared)` : ''}` : `${t.name}: T-shirts on — enter sizes again`);
      reload(); reloadEvent();
    } catch (e) { toast(e.message, 'error'); }
  };

  const groups = {};
  for (const t of data || []) if (showArchived || !t.archived) (groups[t.group_name] ||= []).push(t);
  const archivedCount = (data || []).filter((t) => t.archived).length;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Teams</h1>
          <p className="muted">Each person belongs to one team. A team sits in a group, works for one company, and can have Team Leads who add people.</p>
        </div>
        <div className="row gap-sm wrap">
          <Link to="/add" className="btn">+ Add person</Link>
          <button className="btn btn-primary" onClick={() => setAdding(true)}>New team</button>
        </div>
      </div>
      <ErrorNote error={error} />
      {data && data.length === 0 && <Empty>No teams yet. Create one for each department, for example Production or Security.</Empty>}
      {Object.entries(groups).map(([g, teams]) => (
        <section key={g} className="section">
          <h2 className="group-title">{g}</h2>
          <div className="team-list">
            {teams.map((t) => (
              <div key={t.id} className={`card team-row ${t.archived ? 'retired' : ''}`}>
                <Link to={`/teams/${t.id}`} className="team-main">
                  <div className="team-name">{t.name} {t.archived ? <Badge kind="muted">Archived</Badge> : null}</div>
                  <div className="muted small">{t.company} · Team Leads: {t.leads || 'none'}</div>
                </Link>
                <div className="team-counts small">
                  <span><b>{t.people}</b> people</span>
                  {t.pending > 0 && <span className="text-warn"><b>{t.pending}</b> pending</span>}
                  {t.drafts > 0 && <span><b>{t.drafts}</b> drafts</span>}
                </div>
                <label className="switch" title="T-shirt required">
                  <input type="checkbox" checked={!!t.shirt_required} onChange={() => toggleShirt(t)} disabled={!!t.archived} />
                  <span>{t.shirt_required ? 'T-shirts' : 'No T-shirt'}</span>
                </label>
              </div>
            ))}
          </div>
        </section>
      ))}
      {archivedCount > 0 && (
        <button className="btn btn-ghost btn-sm" onClick={() => setShowArchived(!showArchived)}>
          {showArchived ? 'Hide' : 'Show'} {archivedCount} archived
        </button>
      )}
      {adding && <TeamForm groups={event.groups.filter((g) => !g.archived)} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); reload(); reloadEvent(); toast('Team created'); }} />}
    </div>
  );
}

export function TeamForm({ groups, team, onClose, onSaved }) {
  const [f, setF] = useState(team ? { name: team.name, company: team.company, groupId: team.group_id, shirtRequired: !!team.shirt_required }
    : { name: '', company: '', groupId: groups[0]?.id, shirtRequired: true });
  const [error, setError] = useState(null);
  const locked = team && team.people > 0;
  const submit = async (e) => {
    e.preventDefault();
    try {
      if (team) await patch(`/teams/${team.id}`, locked ? { name: f.name } : { name: f.name, company: f.company, groupId: Number(f.groupId) });
      else await post('/teams', { ...f, groupId: Number(f.groupId) });
      onSaved();
    } catch (err) { setError(err); }
  };
  return (
    <Modal title={team ? 'Edit team' : 'New team'} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <label>Team name<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required placeholder="e.g. Production" /></label>
        <label>Company<input value={f.company} onChange={(e) => setF({ ...f, company: e.target.value })} required disabled={locked} placeholder="Company this team works for" />
          {locked && <span className="hint">Company and group are fixed once the team has people.</span>}
        </label>
        <label>Group
          <select value={f.groupId} onChange={(e) => setF({ ...f, groupId: e.target.value })} disabled={locked}>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
        </label>
        {!team && <label className="check"><input type="checkbox" checked={f.shirtRequired} onChange={(e) => setF({ ...f, shirtRequired: e.target.checked })} /> This team receives T-shirts</label>}
        <ErrorNote error={error} />
        <div className="modal-foot"><button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button><button className="btn btn-primary">Save</button></div>
      </form>
    </Modal>
  );
}
