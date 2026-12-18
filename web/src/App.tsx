import { useCallback, useEffect, useState, type MouseEvent } from 'react';
import DOMPurify from 'dompurify';
import { api, ApiError, download, getToken, setToken, type Me, type RequestDetail, type RequestItem } from './api';
import { loadConfig, signInEntra, signOutEntra, startEntra, type WebConfig } from './auth';

// The four Notes views of COMS, now tabs over one API endpoint.
const VIEWS = [
  { key: 'status', label: 'By Status' },
  { key: 'mine', label: 'My Requests' },
  { key: 'escalations', label: 'Open Escalations' },
  { key: 'number', label: 'By Request No' },
];
const STATUSES = ['open', 'in_progress', 'on_hold', 'closed'];
const LEVEL = ['No Access', 'Depositor', 'Reader', 'Author', 'Editor', 'Designer', 'Manager'];
const fmt = (d: string) => new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });

export function App() {
  const [cfg, setCfg] = useState<WebConfig | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    loadConfig().then(async (c) => {
      setCfg(c);
      const signedIn = c.authMode === 'entra' ? await startEntra(c) : Boolean(getToken());
      if (signedIn) setMe(await api<Me>('/api/me'));
    }).catch((e) => (setToken(null), setError(e.message)));
  }, []);
  if (!cfg) return null;
  if (!me) return cfg.authMode === 'entra' ? <EntraSignIn cfg={cfg} error={error} /> : <SignIn onSignedIn={setMe} />;
  const signOut = () => (cfg.authMode === 'entra' ? signOutEntra() : (setToken(null), setMe(null)));
  return <Main me={me} onSignOut={signOut} />;
}

/** Azure: Microsoft Entra ID sign-in (redirect to Microsoft's page and back). */
function EntraSignIn({ cfg, error }: { cfg: WebConfig; error: string }) {
  return (
    <div className="signin">
      <h1>IEFMS</h1>
      <p className="muted">Facility requests, migrated from the Lotus Notes app COMS.</p>
      {error && <p className="error">{error}</p>}
      <button onClick={() => signInEntra(cfg)}>Sign in with Microsoft</button>
    </div>
  );
}

/** DEV sign-in: pick a directory user. In Azure the Microsoft sign-in above is used instead. */
function SignIn({ onSignedIn }: { onSignedIn: (m: Me) => void }) {
  const [users, setUsers] = useState<{ name: string; email: string; department: string }[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    api<typeof users>('/dev/users').then(setUsers).catch((e) => setError(e.message));
  }, []);
  const signIn = async (email: string) => {
    const { token } = await api<{ token: string }>('/dev/token', { method: 'POST', body: JSON.stringify({ email }) });
    setToken(token);
    onSignedIn(await api<Me>('/api/me'));
  };
  return (
    <div className="signin">
      <h1>IEFMS</h1>
      <p className="muted">Facility requests, migrated from the Lotus Notes app COMS. Development sign-in: choose who you are.</p>
      {error && <p className="error">{error}</p>}
      <div className="users">
        {users.map((u) => (
          <button key={u.email} onClick={() => signIn(u.email)}>
            <strong>{u.name}</strong>
            <span>{u.department}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Main({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const [view, setView] = useState('status');
  const [q, setQ] = useState('');
  const [items, setItems] = useState<RequestItem[]>([]);
  const [total, setTotal] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    const params = new URLSearchParams({ view, limit: '100', ...(q ? { q } : {}) });
    api<{ total: number; items: RequestItem[] }>(`/api/requests?${params}`)
      .then((r) => (setItems(r.items), setTotal(r.total), setError('')))
      .catch((e) => setError(e.message));
  }, [view, q]);
  useEffect(load, [load]);

  return (
    <div className="app">
      <header>
        <strong>IEFMS</strong>
        <span className="muted">
          {me.name} · ACL {LEVEL[me.aclLevel] || me.aclLevel}
          {me.groups.length ? ` · ${me.groups.join(', ')}` : ''}
          {me.roles.length ? ` · [${me.roles.join('], [')}]` : ''}
        </span>
        <button className="link" onClick={onSignOut}>Sign out</button>
      </header>
      <nav>
        {VIEWS.map((v) => (
          <button key={v.key} className={view === v.key ? 'tab active' : 'tab'} onClick={() => setView(v.key)}>
            {v.label}
          </button>
        ))}
        <input placeholder="Search subject or number" value={q} onChange={(e) => setQ(e.target.value)} />
      </nav>
      {error && <p className="error">{error}</p>}
      <div className="split">
        <section className="list">
          <p className="muted">{total} request(s) you are allowed to see</p>
          <table>
            <thead>
              <tr><th>No.</th><th>Subject</th><th>Status</th><th>Priority</th><th>Created</th></tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.id} className={selected === r.id ? 'sel' : ''} onClick={() => setSelected(r.id)}>
                  <td className="nowrap">{r.request_no}</td>
                  <td>{r.restricted && <span title="Restricted (Readers field)">🔒 </span>}{r.escalated && <span className="badge">escalated</span>} {r.subject}</td>
                  <td><span className={`status ${r.status}`}>{r.status.replace('_', ' ')}</span></td>
                  <td>{r.priority ?? '—'}</td>
                  <td className="nowrap">{fmt(r.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <section className="detail">{selected ? <Detail id={selected} onOpen={setSelected} onChanged={load} /> : <p className="muted">Select a request.</p>}</section>
      </div>
    </div>
  );
}

function Detail({ id, onOpen, onChanged }: { id: string; onOpen: (id: string) => void; onChanged: () => void }) {
  const [r, setR] = useState<RequestDetail | null>(null);
  const [error, setError] = useState('');
  const [comment, setComment] = useState('');
  const reload = useCallback(() => {
    api<RequestDetail>(`/api/requests/${id}`).then((d) => (setR(d), setError(''))).catch((e: ApiError) => (setR(null), setError(e.status === 404 ? 'Not found, or you are not allowed to see it.' : e.message)));
  }, [id]);
  useEffect(reload, [reload]);
  if (error) return <p className="error">{error}</p>;
  if (!r) return <p className="muted">Loading…</p>;

  const setStatus = async (status: string) => {
    try {
      await api(`/api/requests/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
      reload();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const addComment = async () => {
    await api(`/api/requests/${id}/comments`, { method: 'POST', body: JSON.stringify({ text: comment }) });
    setComment('');
    reload();
  };
  // Migrated doclinks point at /requests/<id>: open them inside the app.
  const followLink = (e: MouseEvent) => {
    const a = (e.target as HTMLElement).closest('a');
    const m = a?.getAttribute('href')?.match(/^\/requests\/([0-9a-f-]{36})/);
    if (m) {
      e.preventDefault();
      onOpen(m[1]);
    }
  };

  return (
    <div>
      <h2>{r.request_no}: {r.subject}</h2>
      <dl>
        <dt>Status</dt>
        <dd>
          {r.can_edit ? (
            <select value={r.status} onChange={(e) => setStatus(e.target.value)}>
              {STATUSES.map((s) => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}
            </select>
          ) : (
            <span title="Editors can change it, and Authors named in its Authors field; Readers cannot">{r.status.replace('_', ' ')} (read only)</span>
          )}
        </dd>
        <dt>Priority</dt><dd>{r.priority ?? '—'}</dd>
        <dt>Type</dt><dd>{r.request_type ?? '—'}</dd>
        <dt>Location</dt><dd>{r.location ?? '—'}</dd>
        <dt>Requester</dt><dd>{r.requester ?? '—'}</dd>
        <dt>Assignees</dt><dd>{r.assignees.map((a) => a.name).join(', ') || '—'}</dd>
        <dt>Target date</dt><dd>{r.target_date ? fmt(r.target_date) : '—'}</dd>
        <dt>Created</dt><dd>{fmt(r.created_at)}</dd>
        <dt>Notes UNID</dt><dd className="mono">{r.notes_unid}</dd>
      </dl>
      {/* Rich text migrated from Notes: always sanitise HTML before rendering it */}
      <div className="body" onClick={followLink} dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(r.body_html || '') }} />
      {r.attachments.length > 0 && (
        <>
          <h3>Attachments</h3>
          <ul>
            {r.attachments.map((a) => (
              <li key={a.id}><button className="link" onClick={() => download(a.id, a.file_name)}>{a.file_name}</button> <span className="muted">({a.size_bytes} B)</span></li>
            ))}
          </ul>
        </>
      )}
      {r.approvals.length > 0 && (
        <>
          <h3>Approvals</h3>
          <ul>{r.approvals.map((a) => <li key={a.id} id={`approval-${a.id}`}>{a.approver}: {a.decision ?? 'unclear'} · ₹{Number(a.cost).toLocaleString('en-IN')} · {fmt(a.decided_at)}</li>)}</ul>
        </>
      )}
      <h3>Comments</h3>
      {r.comments.map((c) => (
        <div key={c.id} id={`comment-${c.id}`} className="comment">
          <div className="muted">{c.author ?? 'unknown'} · {fmt(c.created_at)}</div>
          <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(c.body_html || '') }} />
        </div>
      ))}
      <textarea placeholder="Add a comment" value={comment} onChange={(e) => setComment(e.target.value)} />
      <button disabled={!comment.trim()} onClick={addComment}>Add comment</button>
    </div>
  );
}
