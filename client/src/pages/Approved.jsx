import { useMemo, useState } from 'react';
import { get } from '../api.js';
import { useSession } from '../App.jsx';
import { useLoad, ErrorNote, Empty } from '../ui.jsx';
import { fmtDate } from '../format.js';

/** Read-only list of people in my teams who are zoned, published and not removed. */
export default function Approved() {
  const { event } = useSession();
  const [teamId, setTeamId] = useState('');
  const [q, setQ] = useState('');
  const { data, error } = useLoad(() => get(`/tl/approved${teamId ? `?teamId=${teamId}` : ''}`), [teamId]);
  const people = useMemo(() => {
    const term = q.trim().toLowerCase();
    return (data?.people || []).filter((p) => !term || `${p.name} ${p.company} ${p.position}`.toLowerCase().includes(term));
  }, [data, q]);
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Approved</h1>
          <p className="muted">People in your teams who are zoned and published. Accreditors can find them at the gate.</p>
        </div>
      </div>
      <div className="filters">
        <input type="search" placeholder="Search name, company or position" value={q} onChange={(e) => setQ(e.target.value)} />
        {event.teams.length > 1 && (
          <select value={teamId} onChange={(e) => setTeamId(e.target.value)} aria-label="Team">
            <option value="">All my teams</option>
            {event.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        )}
        {data && <span className="muted small">{people.length} approved</span>}
      </div>
      <ErrorNote error={error} />
      {data && people.length === 0 && <Empty>No approved people yet. Entries appear here once the Reviewer zones and publishes them.</Empty>}
      {people.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Name</th><th>Company</th><th>Team</th><th>Position</th><th>Work period</th><th>Zone</th><th>Available</th></tr></thead>
            <tbody>
              {people.map((p) => (
                <tr key={p.id}>
                  <td className="cell-name">{p.name}</td>
                  <td>{p.company}</td>
                  <td>{p.team}</td>
                  <td>{p.position}</td>
                  <td className="nowrap">{p.work_period}</td>
                  <td className="nowrap"><span className="zone-pill">Z{p.zone_number}</span> {p.zone_name}</td>
                  <td>
                    <div className="avail">
                      {data.days.map((d) => {
                        const v = p.availability[d.id];
                        return <span key={d.id} className={`dot ${v ? 'yes' : 'no'}`} title={`${fmtDate(d.date)}: ${v ? 'Yes' : 'No'}`} />;
                      })}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
