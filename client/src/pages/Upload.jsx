import { useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, post, del, download } from '../api.js';
import { useSession } from '../App.jsx';
import { useToast, ErrorNote, Badge, Empty, Modal } from '../ui.jsx';
import { fmtDate } from '../format.js';

const SIZES = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL'];
const PERIODS = ['Before Event Only', 'Before & During Event'];
const STATUS_KIND = { new: 'info', changed: 'warn', unchanged: 'muted' };
// Columns that can be cleared in one action. Name and company are required and never offered.
const CLEARABLE = { shirt_size: ['T-shirt size', 'shirtSize', 'shirtCleared'], position: ['Position', 'position'], job_description: ['Job description', 'jobDescription'], work_period: ['Work period', 'workPeriod', 'workPeriodCleared'] };

export default function Upload() {
  const { event, user } = useSession();
  const toast = useToast();
  const [params] = useSearchParams();
  const teams = event.teams.filter((t) => !t.archived);
  const [teamId, setTeamId] = useState(params.get('team') || teams[0]?.id || '');
  const [selected, setSelected] = useState(new Set());
  const [clearing, setClearing] = useState(null);
  const [undo, setUndo] = useState([]); // [{rows, clear}] — clears are undoable until the upload is confirmed
  const [preview, setPreview] = useState(null);
  const [rows, setRows] = useState([]);
  const [meta, setMeta] = useState({});
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const [result, setResult] = useState(null);
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [fillCompany, setFillCompany] = useState('');
  const fileRef = useRef(null);

  const load = (p) => {
    setPreview(p);
    setMeta({ teamLead: p.teamLead, contactNumber: p.contactNumber });
    setRows(p.rows.map((r) => ({ ...r, decision: r.issues.length ? '' : 'import' })));
    setSelected(new Set());
    setUndo([]);
  };

  const onFile = async (file) => {
    if (!file) return;
    if (!teamId) return setError(new Error('Pick a team first'));
    setError(null);
    setResult(null);
    setBusy(true);
    const form = new FormData();
    form.append('teamId', teamId);
    form.append('file', file);
    try {
      load(await api('/uploads', { method: 'POST', form, timeout: 90000 }));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const revalidate = async (nextRows = rows, nextTeam = teamId) => {
    try {
      const p = await post(`/uploads/${preview.id}/validate`, { teamId: nextTeam, rows: nextRows });
      const decisions = new Map(nextRows.map((r) => [r.rowNumber, r.decision]));
      setPreview(p);
      setRows(p.rows.map((r) => {
        const prev = decisions.get(r.rowNumber);
        return { ...r, decision: prev === 'skip' || prev === 'accept' ? prev : r.issues.length ? '' : 'import' };
      }));
    } catch (e) {
      toast(e.message, 'error');
    }
  };

  const edit = (i, patch) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const setDecision = (i, decision) => edit(i, { decision });

  const unresolved = rows.filter((r) => r.decision === '' || (r.decision !== 'skip' && r.issues.some((x) => x.blocking))).length;
  const counts = useMemo(() => ({
    import: rows.filter((r) => r.decision !== 'skip').length,
    skip: rows.filter((r) => r.decision === 'skip').length,
    issues: rows.filter((r) => r.issues.length).length,
  }), [rows]);

  const bulkDecide = (decision) => setRows(rows.map((r) => (r.issues.length && !r.issues.some((x) => x.blocking && decision === 'accept') ? { ...r, decision } : r)));

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await post(`/uploads/${preview.id}/confirm`, { ...meta, teamId, rows, clears: undo.map((u) => u.clear) });
      setResult({ ...r, team: teams.find((t) => t.id === Number(teamId))?.name });
      setPreview(null);
      setRows([]);
      toast('Upload saved and sent for review');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (preview) await del(`/uploads/${preview.id}`).catch(() => {});
    setPreview(null);
    setRows([]);
  };

  // Clear a column for the whole file (the team) or the selected rows. Undoable until confirmed.
  const applyClear = ({ column, scope }) => {
    const [label, field, flag] = CLEARABLE[column];
    const inScope = (r, i) => scope === 'file' || selected.has(i);
    let count = 0;
    const next = rows.map((r, i) => {
      if (!inScope(r, i) || !r[field]) return r;
      count++;
      return { ...r, [field]: '', ...(flag ? { [flag]: true } : {}) };
    });
    const scopeLabel = scope === 'file' ? `whole file ${preview.filename}` : `${selected.size} selected rows`;
    setUndo([...undo, { rows, clear: { column, scope: scopeLabel, count } }]);
    setRows(next);
    setClearing(null);
    toast(`${label}: ${count} cells cleared`);
    revalidate(next);
  };
  const undoClear = () => {
    const last = undo[undo.length - 1];
    setUndo(undo.slice(0, -1));
    setRows(last.rows);
    revalidate(last.rows);
  };
  // Fill the Company cell of empty rows (or of the selected rows) in one go.
  const applyFill = () => {
    const value = fillCompany.trim();
    if (!value) return;
    let n = 0;
    const next = rows.map((r, i) => {
      if (selected.size ? !selected.has(i) : r.company) return r;
      n++;
      return { ...r, company: value };
    });
    setRows(next);
    toast(`Company set on ${n} ${n === 1 ? 'row' : 'rows'}`);
    revalidate(next);
  };
  const companies = [...new Set(rows.map((r) => r.company).filter(Boolean))];
  const emptyCompany = rows.filter((r) => !r.company && r.decision !== 'skip').length;
  const team = teams.find((t) => t.id === Number(teamId));

  const dayCols = event.days.filter((d) => preview?.dayIds?.includes(d.id));
  const shown = rows.map((r, i) => [r, i]).filter(([r]) => !onlyIssues || r.issues.length);

  return (
    <div className="page page-wide">
      <div className="page-head">
        <div>
          <h1>Upload to a team</h1>
          <p className="muted">One Excel file per upload, into one team. People in the file can come from different companies; put each person’s company in the COMPANY column. A later file adds to the team: people already in it (same name and company) are updated, everyone else is added. Everything goes to the Reviewer.</p>
        </div>
        <button className="btn btn-ghost" onClick={() => download(`/template${teamId ? `?teamId=${teamId}` : ''}`)}>Download blank template</button>
      </div>

      {result && (
        <div className="note note-ok">
          <b>{result.team}</b>: {result.new} added, {result.changed} updated, {result.unchanged} unchanged{result.skipped ? `, ${result.skipped} skipped` : ''}
          {' '}from {result.companies} {result.companies === 1 ? 'company' : 'companies'}. They are now with the Reviewer.
          {user.role === 'team_lead' ? <> <Link to="/entries">See My entries →</Link></> : <> <Link to={`/review/${result.submissionId}`}>Open in review →</Link></>}
        </div>
      )}

      {!preview && (
        <div className="card upload-card">
          {teams.length === 0 ? (
            <div className="note note-warn">{user.role === 'admin' ? <>No teams yet. <Link to="/teams">Create a team</Link> before uploading.</> : 'You are not assigned to any active team. Ask an Admin.'}</div>
          ) : (
            <label>Team
              <select value={teamId} onChange={(e) => setTeamId(e.target.value)}>
                {teams.map((t) => <option key={t.id} value={t.id}>{t.name} · {t.group_name}{t.shirt_required ? '' : ' · No T-shirt'}</option>)}
              </select>
            </label>
          )}
          <div
            className={`dropzone ${drag ? 'drag' : ''}`}
            onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); onFile(e.dataTransfer.files[0]); }}
            onClick={() => fileRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && fileRef.current?.click()}
          >
            <input ref={fileRef} type="file" accept=".xlsx" hidden onChange={(e) => onFile(e.target.files[0])} />
            <div className="dropzone-icon" aria-hidden>⇪</div>
            <div><b>{busy ? 'Reading file…' : `Drop the Excel file for ${team?.name || 'the team'} here`}</b></div>
            <div className="muted small">or click to choose · .xlsx in the Flytime template</div>
          </div>
          {event.days.length === 0 && <div className="note note-warn">No event days configured — availability columns will be ignored. <Link to="/settings">Set event days</Link>.</div>}
          <ErrorNote error={error} />
        </div>
      )}

      {preview && (
        <>
          <div className="card preview-head">
            <div className="grid-3">
              <label>Team
                <select value={teamId} onChange={(e) => { setTeamId(e.target.value); revalidate(rows, e.target.value); }}>
                  {teams.map((t) => <option key={t.id} value={t.id}>{t.name} · {t.group_name}{t.shirt_required ? '' : ' · No T-shirt'}</option>)}
                </select>
              </label>
              <label>Team lead<input value={meta.teamLead} onChange={(e) => setMeta({ ...meta, teamLead: e.target.value })} /></label>
              <label>Contact number<input value={meta.contactNumber} onChange={(e) => setMeta({ ...meta, contactNumber: e.target.value })} /></label>
            </div>
            <div className="row gap wrap small">
              <span>File: <b>{preview.filename}</b></span>
              <span>{rows.length} rows · {companies.length} {companies.length === 1 ? 'company' : 'companies'} · {counts.issues} with issues</span>
              {dayCols.length > 0 && <span>Days: {dayCols.map((d) => fmtDate(d.date)).join(', ')}</span>}
            </div>
            {preview.existingTeam && (
              <div className="note note-info">
                <b>Adds to {preview.team.name}</b>, which already has {preview.existingTeam.people} people.
                {' '}{rows.filter((r) => r.status === 'new').length} new, {rows.filter((r) => r.status === 'changed').length} updated (same name and company; zones, shirts and check-ins are kept).
                {' '}Nobody already in the team is removed.
              </div>
            )}
            {preview.warnings.map((w) => <div className="note note-warn small" key={w}>{w}</div>)}
          </div>

          <div className="filters">
            <label className="check"><input type="checkbox" checked={onlyIssues} onChange={(e) => setOnlyIssues(e.target.checked)} /> Only rows with issues</label>
            <button className="btn btn-sm" onClick={() => bulkDecide('accept')}>Accept all flagged as is</button>
            <button className="btn btn-sm" onClick={() => bulkDecide('skip')}>Skip all flagged</button>
            <button className="btn btn-sm btn-ghost" onClick={() => revalidate()}>Re-check fixes</button>
            <select value="" onChange={(e) => e.target.value && setClearing(e.target.value)} aria-label="Clear a column">
              <option value="">Clear a column…</option>
              {Object.entries(CLEARABLE).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
            </select>
            {undo.length > 0 && <button className="btn btn-sm" onClick={undoClear}>Undo clear ({undo[undo.length - 1].clear.count})</button>}
            {selected.size > 0 && <span className="small muted">{selected.size} rows selected <button className="btn-link" onClick={() => setSelected(new Set())}>clear</button></span>}
          </div>
          {(emptyCompany > 0 || selected.size > 0) && (
            <form className="filters fill-company" onSubmit={(e) => { e.preventDefault(); applyFill(); }}>
              <span className="small">{selected.size ? `Set the company on ${selected.size} selected rows:` : `${emptyCompany} ${emptyCompany === 1 ? 'row has' : 'rows have'} no company. Fill them with:`}</span>
              <input value={fillCompany} onChange={(e) => setFillCompany(e.target.value)} list="file-companies" placeholder="Company name" aria-label="Company to fill" />
              <datalist id="file-companies">{companies.map((c) => <option key={c} value={c} />)}</datalist>
              <button className="btn btn-sm" disabled={!fillCompany.trim()}>Apply</button>
            </form>
          )}

          <div className="table-wrap">
            <table className="table preview-table">
              <thead>
                <tr>
                  <th><input type="checkbox" aria-label="Select all rows" checked={shown.length > 0 && shown.every(([, i]) => selected.has(i))}
                    onChange={(e) => setSelected(e.target.checked ? new Set(shown.map(([, i]) => i)) : new Set())} /></th>
                  <th>Row</th><th>Name</th><th>Company</th><th>Issues</th><th>Decision</th><th>Position</th><th className="col-job">Job description</th><th>Work period</th><th>Shirt</th>
                  {dayCols.map((d) => <th key={d.id} className="day-col">{fmtDate(d.date).split(' ').slice(1).join(' ')}</th>)}
                </tr>
              </thead>
              <tbody>
                {shown.map(([r, i]) => {
                  const codes = new Set(r.issues.map((x) => x.code));
                  return (
                    <tr key={r.rowNumber} className={r.decision === 'skip' ? 'row-removed' : r.issues.length ? 'row-issue' : ''}>
                      <td><input type="checkbox" checked={selected.has(i)} onChange={() => { const n = new Set(selected); n.has(i) ? n.delete(i) : n.add(i); setSelected(n); }} aria-label={`Select row ${r.rowNumber}`} /></td>
                      <td className="muted">{r.rowNumber}</td>
                      <td><input className={codes.has('missing_name') ? 'invalid' : ''} value={r.name} onChange={(e) => edit(i, { name: e.target.value })} onBlur={() => revalidate()} />
                        {preview.existingTeam && <Badge kind={STATUS_KIND[r.status]}>{r.status === 'changed' ? 'update' : r.status}</Badge>}
                      </td>
                      <td><input className={codes.has('missing_company') ? 'invalid' : ''} value={r.company} onChange={(e) => edit(i, { company: e.target.value })} onBlur={() => revalidate()} list="file-companies" aria-label={`Company for row ${r.rowNumber}`} /></td>
                      <td className="issues">{r.issues.map((x) => <div key={x.code} className={x.blocking ? 'text-danger' : 'text-warn'}>{x.message}</div>)}</td>
                      <td>
                        {r.issues.length === 0 ? (
                          <select value={r.decision === 'skip' ? 'skip' : 'import'} onChange={(e) => setDecision(i, e.target.value)}>
                            <option value="import">Import</option><option value="skip">Skip</option>
                          </select>
                        ) : (
                          <select className={r.decision === '' ? 'invalid' : ''} value={r.decision} onChange={(e) => setDecision(i, e.target.value)}>
                            <option value="">Decide…</option>
                            {!r.issues.some((x) => x.blocking) && <option value="accept">Accept as is</option>}
                            <option value="skip">Skip row</option>
                          </select>
                        )}
                      </td>
                      <td><input value={r.position} onChange={(e) => edit(i, { position: e.target.value })} /></td>
                      <td className="col-job"><input value={r.jobDescription} onChange={(e) => edit(i, { jobDescription: e.target.value })} /></td>
                      <td>
                        <select className={codes.has('work_period') ? 'invalid' : ''} value={PERIODS.includes(r.workPeriod) ? r.workPeriod : ''} onChange={(e) => { const next = rows.map((x, j) => (j === i ? { ...x, workPeriod: e.target.value } : x)); setRows(next); revalidate(next); }}>
                          <option value="">{PERIODS.includes(r.workPeriod) ? '—' : r.workPeriod || '—'}</option>
                          {PERIODS.map((p) => <option key={p}>{p}</option>)}
                        </select>
                      </td>
                      <td>
                        {r.noShirt ? <span className="muted small nowrap">No T-shirt</span> :
                        <select className={codes.has('shirt_size') ? 'invalid' : ''} value={SIZES.includes(r.shirtSize) ? r.shirtSize : ''} onChange={(e) => { const next = rows.map((x, j) => (j === i ? { ...x, shirtSize: e.target.value } : x)); setRows(next); revalidate(next); }}>
                          <option value="">{SIZES.includes(r.shirtSize) ? '—' : r.shirtSize || '—'}</option>
                          {SIZES.map((s) => <option key={s}>{s}</option>)}
                        </select>}
                      </td>
                      {dayCols.map((d) => {
                        const v = r.availability?.[d.id];
                        return <td key={d.id} className="day-col"><span className={`dot ${v === true ? 'yes' : v === false ? 'no' : 'unk'}`} title={v === true ? 'Yes' : v === false ? 'No' : 'Not Yes/No'} /></td>;
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {shown.length === 0 && <Empty>No rows with issues.</Empty>}
          </div>

          <ErrorNote error={error} />
          {error?.data?.unresolved && <div className="note note-error small">Rows: {error.data.unresolved.map((u) => u.rowNumber).join(', ')}</div>}
          <div className="sticky-foot">
            <span>{counts.import} to import · {counts.skip} skipped{unresolved ? <span className="text-warn"> · {unresolved} need a decision</span> : ''}</span>
            <div className="row gap-sm">
              <button className="btn btn-ghost" onClick={cancel}>Cancel</button>
              <button className="btn btn-primary" disabled={busy || unresolved > 0} onClick={confirm}>{busy ? 'Saving…' : 'Confirm and send for review'}</button>
            </div>
          </div>
        </>
      )}
      {clearing && (
        <ClearModal column={clearing} rows={rows} selected={selected} filename={preview?.filename}
          onClose={() => setClearing(null)} onConfirm={applyClear} />
      )}
    </div>
  );
}

function ClearModal({ column, rows, selected, filename, onClose, onConfirm }) {
  const [label, field] = CLEARABLE[column];
  const [scope, setScope] = useState(selected.size ? 'selected' : 'file');
  const inScope = (r, i) => scope === 'file' || selected.has(i);
  const count = rows.filter((r, i) => inScope(r, i) && r[field]).length;
  return (
    <Modal title={`Clear ${label}`} onClose={onClose}>
      <div className="form">
        <label>Which rows?
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="file">Whole file ({filename})</option>
            {selected.size > 0 && <option value="selected">{selected.size} selected rows</option>}
          </select>
        </label>
        <p><b>{count}</b> {label.toLowerCase()} {count === 1 ? 'cell' : 'cells'} will be cleared. You can undo this until you confirm the upload.</p>
        <div className="modal-foot">
          <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn btn-danger" disabled={!count} onClick={() => onConfirm({ column, scope })}>Clear {count}</button>
        </div>
      </div>
    </Modal>
  );
}
