import { useState } from 'react';
import { Link } from 'react-router-dom';
import { get, post, del, put } from '../api.js';
import { useLoad, useToast, ErrorNote, Badge, Empty } from '../ui.jsx';
import { useSession } from '../App.jsx';
import { ENTRY_STATUS, fmtDateTime } from '../format.js';

const FILTERS = [['', 'All'], ['draft', 'Drafts'], ['submitted', 'In review'], ['approved', 'Approved'], ['not_approved', 'Not approved']];

export default function MyEntries() {
  const { event } = useSession();
  const toast = useToast();
  const { data, error, reload } = useLoad(() => get('/entries'), []);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [onlyMine, setOnlyMine] = useState(false);

  const act = async (fn, msg) => {
    setBusy(true);
    try { await fn(); toast(msg); await reload(); } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  };
  const withdraw = (e) => window.confirm(`Withdraw ${e.name} from review? It goes back to your drafts.`) &&
    act(() => post(`/entries/people/${e.id}/withdraw`), `${e.name} withdrawn to drafts`);
  const deleteDraft = (e) => window.confirm(`Delete the draft for ${e.name}?`) &&
    act(() => del(`/entries/drafts/${e.id}`), 'Draft deleted');
  const submitDraft = async (e) => {
    const d = await get(`/entries/drafts/${e.id}`);
    act(() => put(`/entries/drafts/${e.id}`, { action: 'submit', teamId: d.teamId, data: d.data }), `${e.name} submitted for review`);
  };

  const rows = (data || []).filter((e) => (!filter || e.status === filter) && (!onlyMine || e.kind === 'draft' || e.mine));
  const count = (s) => (data || []).filter((e) => e.status === s).length;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>My entries</h1>
          <p className="muted">Everyone added or uploaded to {event.teams.map((t) => t.name).join(', ') || 'your teams'}, by you or an Admin, with their status. You can edit or withdraw your own entries until the Reviewer acts on them.</p>
        </div>
        <div className="row gap-sm wrap">
          <Link to="/upload" className="btn">Upload file</Link>
          <Link to="/add" className="btn btn-primary">+ Add person</Link>
        </div>
      </div>
      <div className="tabs" role="tablist">
        {FILTERS.map(([k, label]) => (
          <button key={k} role="tab" aria-selected={filter === k} className={filter === k ? 'on' : ''} onClick={() => setFilter(k)}>
            {label}{k && data ? <span className="tab-count">{count(k)}</span> : null}
          </button>
        ))}
      </div>
      <label className="check small"><input type="checkbox" checked={onlyMine} onChange={(e) => setOnlyMine(e.target.checked)} /> Only people I added</label>
      <ErrorNote error={error} />
      {data && data.length === 0 && <Empty>No entries yet. <Link to="/add">Add your first person</Link>.</Empty>}
      {data && data.length > 0 && rows.length === 0 && <Empty>Nothing here.</Empty>}
      {rows.length > 0 && (
        <div className="entry-list">
          {rows.map((e) => {
            const [label, kind] = ENTRY_STATUS[e.status];
            return (
              <div key={`${e.kind}-${e.id}`} className="card entry-row">
                <div className="grow">
                  <div className="entry-name">{e.name} <Badge kind={kind}>{label}</Badge>{e.uploaded && !e.addedBy && <Badge>Uploaded</Badge>}{e.addedBy && <Badge kind="info">{e.uploaded ? 'Uploaded' : 'Added'} by {e.addedBy}</Badge>}{e.zone ? <span className="zone-pill">Z{e.zone}</span> : null}</div>
                  <div className="muted small">{e.team}{e.company ? ` · ${e.company}` : ''}{e.position ? ` · ${e.position}` : ''} · updated {fmtDateTime(e.updatedAt)}</div>
                  {e.note && <div className="reviewer-note"><b>Reviewer note:</b> {e.note.text}</div>}
                </div>
                <div className="row gap-sm wrap">
                  {e.kind === 'draft' && <>
                    <Link className="btn btn-sm" to={`/add?draft=${e.id}`}>Edit</Link>
                    <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => submitDraft(e)}>Submit</button>
                    <button className="btn btn-sm btn-ghost text-danger" disabled={busy} onClick={() => deleteDraft(e)}>Delete</button>
                  </>}
                  {e.kind === 'person' && e.editable && <>
                    <Link className="btn btn-sm" to={`/add?person=${e.id}`}>Edit</Link>
                    <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => withdraw(e)}>Withdraw</button>
                  </>}
                  {e.kind === 'person' && !e.editable && e.mine && <span className="muted small">Reviewed — ask the Reviewer to change</span>}
                  {e.kind === 'person' && !e.mine && <span className="muted small">View only</span>}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
