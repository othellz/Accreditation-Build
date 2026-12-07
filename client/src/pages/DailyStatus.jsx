import { useMemo, useState } from 'react';
import { get } from '../api.js';
import { useSession } from '../App.jsx';
import { useLoad, ErrorNote, Empty, Stat, Badge } from '../ui.jsx';
import { fmtDate, fmtTime } from '../format.js';

const SHIRT = { yes: ['Yes', 'ok'], no: ['No', 'muted'], no_tshirt: ['No T-shirt', 'neutral'] };

/** Accreditation status per person for a day, from the same records as reconciliation. */
export default function DailyStatus() {
  const { event } = useSession();
  const [dayId, setDayId] = useState(event.defaultDayId);
  const [teamId, setTeamId] = useState('');
  const [show, setShow] = useState('');
  const [q, setQ] = useState('');
  const { data, error } = useLoad(() => get(`/tl/status?dayId=${dayId}${teamId ? `&teamId=${teamId}` : ''}`), [dayId, teamId]);

  const people = useMemo(() => {
    const term = q.trim().toLowerCase();
    return (data?.people || []).filter((p) =>
      (!term || p.name.toLowerCase().includes(term)) &&
      (!show || (show === 'yes' ? p.attendedAt : !p.attendedAt)));
  }, [data, q, show]);
  const totals = (data?.teams || []).reduce((t, x) => ({ approved: t.approved + x.approved, accredited: t.accredited + x.accredited, notYet: t.notYet + x.notYet }), { approved: 0, accredited: 0, notYet: 0 });

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Daily status</h1>
          <p className="muted">Who from your teams has been accredited on the chosen day.</p>
        </div>
      </div>
      <div className="filters">
        <select value={dayId} onChange={(e) => setDayId(Number(e.target.value))} aria-label="Day">
          {event.days.map((d, i) => <option key={d.id} value={d.id}>Day {i + 1} · {fmtDate(d.date)}{d.date === event.today ? ' (today)' : ''}</option>)}
        </select>
        {event.teams.length > 1 && (
          <select value={teamId} onChange={(e) => setTeamId(e.target.value)} aria-label="Team">
            <option value="">All my teams</option>
            {event.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        )}
      </div>
      <ErrorNote error={error} />
      {data && (
        <>
          <div className="stats">
            <Stat label="Approved" value={totals.approved} />
            <Stat label={`Accredited ${data.day.date === event.today ? 'today' : fmtDate(data.day.date)}`} value={totals.accredited} />
            <Stat label="Not yet" value={totals.notYet} />
          </div>
          {data.teams.length > 1 && (
            <div className="table-wrap">
              <table className="table compact num-table">
                <thead><tr><th>Team</th><th>Approved</th><th>Accredited</th><th>Not yet</th></tr></thead>
                <tbody>{data.teams.map((t) => <tr key={t.id}><td>{t.name}</td><td>{t.approved}</td><td><b>{t.accredited}</b></td><td>{t.notYet}</td></tr>)}</tbody>
              </table>
            </div>
          )}
          <div className="day-strip" aria-label="Accredited per day">
            {data.perDay.map((d) => (
              <button key={d.id} className={d.id === data.day.id ? 'on' : ''} onClick={() => setDayId(d.id)}>
                <span>{fmtDate(d.date)}</span><b>{d.accredited}</b>
              </button>
            ))}
          </div>
          <div className="filters">
            <input type="search" placeholder="Search name" value={q} onChange={(e) => setQ(e.target.value)} />
            <div className="seg seg-sm">
              {[['', 'Everyone'], ['yes', 'Accredited'], ['no', 'Not yet']].map(([k, l]) => (
                <button key={k} className={show === k ? 'on' : ''} onClick={() => setShow(k)}>{l}</button>
              ))}
            </div>
          </div>
          {people.length === 0 ? <Empty>No one to show.</Empty> : (
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Name</th><th className="hide-sm">Team</th><th className="hide-sm">Zone</th><th>Status</th><th>Shirt</th></tr></thead>
                <tbody>
                  {people.map((p) => {
                    const [sl, sk] = SHIRT[p.shirt];
                    return (
                      <tr key={p.id}>
                        <td><div className="cell-name">{p.name}</div><div className="muted small">{p.company}{p.position ? ` · ${p.position}` : ''}{event.teams.length > 1 ? ` · ${p.team}` : ''}</div></td>
                        <td className="hide-sm">{p.team}</td>
                        <td className="hide-sm"><span className="zone-pill">Z{p.zone}</span></td>
                        <td>{p.attendedAt ? <Badge kind="ok">Accredited {fmtTime(p.attendedAt)}</Badge> : <Badge kind="muted">Not yet</Badge>}</td>
                        <td><Badge kind={sk}>{sl}</Badge></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
