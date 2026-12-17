-- Phase 2 additions to the IEFMS schema (idempotent; applied when the API starts).

-- New records created in IEFMS have no Notes UNID: the legacy key becomes optional.
ALTER TABLE comments ALTER COLUMN notes_unid DROP NOT NULL;

-- Columns the EscalateOverdue agent used to write (now written by the Azure Function).
ALTER TABLE requests ADD COLUMN IF NOT EXISTS escalated boolean NOT NULL DEFAULT false;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS escalated_at timestamptz;
CREATE INDEX IF NOT EXISTS requests_escalated_idx ON requests (escalated) WHERE escalated;   -- the "Open Escalations" view

-- The COMS ACL, as data. Levels follow Notes: 0 no access, 2 reader, 3 author, 4 editor, 6 manager.
CREATE TABLE IF NOT EXISTS acl_entries (
  principal_type text NOT NULL CHECK (principal_type IN ('default', 'user', 'group')),
  principal      text NOT NULL,
  level          int  NOT NULL,
  PRIMARY KEY (principal_type, principal)
);
INSERT INTO acl_entries VALUES
  ('default', '-Default-', 3),
  ('group', 'OpsTeam', 4),
  ('group', 'FacilitiesTeam', 3),
  ('user', 'CN=John DSouza/OU=IT/O=Acme', 6)
ON CONFLICT DO NOTHING;

-- A user's effective ACL level = the highest of -Default-, their own entry and their groups' entries.
CREATE OR REPLACE FUNCTION acl_level(p_user uuid) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT coalesce(max(level), 0) FROM (
    SELECT level FROM acl_entries WHERE principal_type = 'default'
    UNION ALL SELECT a.level FROM acl_entries a JOIN users u ON a.principal_type = 'user' AND a.principal = u.notes_name WHERE u.id = p_user
    UNION ALL SELECT a.level FROM acl_entries a JOIN user_groups g ON a.principal_type = 'group' AND a.principal = g.group_name WHERE g.user_id = p_user
  ) x
$$;

-- Notes edit rule: Editor and above edit every document they can read;
-- an Author edits only documents whose Authors field names them (directly, by group or by role).
CREATE OR REPLACE FUNCTION can_edit(p_user uuid, p_request uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT can_read(p_user, p_request) AND (
    acl_level(p_user) >= 4
    OR (acl_level(p_user) = 3 AND EXISTS (
      SELECT 1 FROM document_access a
      WHERE a.request_id = p_request AND a.access = 'edit' AND (
        (a.principal_type = 'user' AND a.principal = p_user::text)
        OR (a.principal_type = 'group' AND EXISTS (SELECT 1 FROM user_groups g WHERE g.group_name = a.principal AND g.user_id = p_user))
        OR (a.principal_type = 'role' AND EXISTS (SELECT 1 FROM user_roles r WHERE r.role_name = a.principal AND r.user_id = p_user))
      )))
  )
$$;

-- Who changed what (Notes kept $UpdatedBy and a revision history; IEFMS keeps an audit log).
CREATE TABLE IF NOT EXISTS audit_log (
  id         bigserial PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  user_id    uuid REFERENCES users(id),
  request_id uuid REFERENCES requests(id),
  action     text NOT NULL,
  detail     jsonb
);

-- Outbox: the Function writes notifications here; a sender (Logic App / Azure Communication Services email)
-- delivers them. Writing to a table first means a mail outage never loses an escalation.
CREATE TABLE IF NOT EXISTS notifications (
  id         bigserial PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  to_user_id uuid REFERENCES users(id),
  subject    text NOT NULL,
  body       text NOT NULL,
  sent_at    timestamptz
);
