import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { get, post, put } from '../api.js';
import { useSession } from '../App.jsx';
import { useToast, Empty } from '../ui.jsx';
import PersonForm from './PersonForm.jsx';

/** Add one person, or edit a draft (?draft=) or a submitted person (?person=). */
export default function AddPerson() {
  const { user, event } = useSession();
  const toast = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const draftId = params.get('draft');
  const personId = params.get('person');
  const back = params.get('back');
  const [record, setRecord] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [lastSaved, setLastSaved] = useState(null);

  useEffect(() => {
    setRecord(null);
    if (draftId) get(`/entries/drafts/${draftId}`).then(setRecord).catch(setError);
    else if (personId) get(`/entries/people/${personId}`).then(setRecord).catch(setError);
  }, [draftId, personId]);

  const mode = draftId ? 'draft' : personId ? 'person' : 'new';

  const onSubmit = useCallback(async ({ action, teamId, data, zoneId }, resetForNext) => {
    setBusy(true);
    setError(null);
    try {
      if (mode === 'person') {
        await put(`/entries/people/${personId}`, { data });
        toast('Changes saved');
        navigate(back || (user.role === 'admin' ? -1 : '/entries'));
      } else if (mode === 'draft') {
        await put(`/entries/drafts/${draftId}`, { action, teamId, data, zoneId });
        toast(action === 'draft' ? 'Draft saved' : `${data.name} submitted for review`);
        navigate(back || (user.role === 'admin' ? -1 : '/entries'));
      } else {
        await post('/entries', { action, teamId, data, zoneId });
        setLastSaved({ name: data.name, action });
        toast(action === 'draft' ? `Draft saved: ${data.name}` : `${data.name} submitted for review`);
        resetForNext();
      }
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }, [mode, personId, draftId, navigate, back, toast, user.role]);

  const activeTeams = event.teams.filter((t) => !t.archived);
  if (!activeTeams.length) {
    return <div className="page"><Empty>{user.role === 'admin' ? <>No teams yet. <Link to="/teams">Create a team</Link> first.</> : 'You are not assigned to any active team. Ask an Admin.'}</Empty></div>;
  }

  const presetTeam = params.get('team');
  return (
    <div className="page page-narrow">
      <div className="page-head">
        <div>
          <h1>{mode === 'person' ? 'Edit person' : mode === 'draft' ? 'Edit draft' : 'Add person'}</h1>
          <p className="muted">
            {mode === 'person' ? 'Changes are allowed until the Reviewer zones or removes this person.'
              : 'Same details as one row of the Excel template. Submitted people go to the Reviewer as Pending.'}
          </p>
        </div>
        {back && <Link className="btn btn-ghost" to={back}>Back</Link>}
      </div>
      {lastSaved && mode === 'new' && (
        <div className="note note-ok small">
          {lastSaved.action === 'draft' ? 'Draft saved' : 'Submitted'}: <b>{lastSaved.name}</b>. Add another below (same team), or{' '}
          <Link to={user.role === 'admin' ? '/teams' : '/entries'}>{user.role === 'admin' ? 'go to Teams' : 'see My entries'}</Link>.
        </div>
      )}
      {(mode === 'new' || record) ? (
        <div className="card">
          <PersonForm
            key={record ? `${mode}-${record.id}` : 'new'}
            mode={mode}
            teamId={record?.teamId || presetTeam || ''}
            data={record?.data}
            attendeeId={personId ? Number(personId) : undefined}
            onSubmit={onSubmit}
            busy={busy}
            error={error}
          />
        </div>
      ) : error ? <div className="note note-error">{error.message}</div> : <p className="muted">Loading…</p>}
    </div>
  );
}
