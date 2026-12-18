-- IEFMS target schema (Azure Database for PostgreSQL).
-- Notes is a document store; here every Notes concept gets a relational home:
--   form            -> table             multi-value field -> child table
--   UNID            -> notes_unid column (kept forever: it is the link back to the source, used for re-runs and audits)
--   Readers/Authors -> document_access    ACL groups/roles -> user_groups / user_roles
--   response doc    -> foreign key to the parent

CREATE TABLE IF NOT EXISTS users (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notes_name   text UNIQUE NOT NULL,          -- CN=Ravi Kumar/OU=Ops/O=Acme
  display_name text NOT NULL,                 -- Ravi Kumar
  email        text,                          -- the Entra ID sign-in name; NULL = person left, no account
  department   text
);
-- The person's Microsoft Entra ID object ID. Sign-in is matched on this, never on the e-mail address, which can
-- change or be reused. Filled by `npm run link-entra` from the tenant's user list.
ALTER TABLE users ADD COLUMN IF NOT EXISTS entra_oid uuid UNIQUE;

-- Notes groups become Entra ID security groups; membership is mirrored here for authorization checks.
CREATE TABLE IF NOT EXISTS user_groups (
  group_name text NOT NULL,
  user_id    uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (group_name, user_id)
);

-- ACL roles such as [Admin] become Entra ID app roles.
CREATE TABLE IF NOT EXISTS user_roles (
  role_name text NOT NULL,
  user_id   uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (role_name, user_id)
);

CREATE TABLE IF NOT EXISTS requests (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notes_unid   char(32) UNIQUE NOT NULL,
  request_no   text NOT NULL,
  subject      text NOT NULL,
  request_type text,
  priority     text CHECK (priority IN ('high', 'medium', 'low')),
  status       text NOT NULL CHECK (status IN ('open', 'in_progress', 'on_hold', 'closed')),
  location     text,
  requester_id uuid REFERENCES users(id),
  target_date  date,
  body_html    text,
  restricted   boolean NOT NULL DEFAULT false,  -- true = the Notes document had a Readers field
  created_at   timestamptz NOT NULL,
  modified_at  timestamptz NOT NULL,
  deleted_at   timestamptz,                      -- soft delete: deletion stubs from the delta export
  migrated_at  timestamptz NOT NULL DEFAULT now()
);
-- Written by the EscalateOverdue agent in Notes and by the Azure Function after go-live. Migrated, so that the
-- Function does not escalate (and e-mail managers about) requests the agent already escalated.
ALTER TABLE requests ADD COLUMN IF NOT EXISTS escalated boolean NOT NULL DEFAULT false;
ALTER TABLE requests ADD COLUMN IF NOT EXISTS escalated_at timestamptz;
CREATE INDEX IF NOT EXISTS requests_escalated_idx ON requests (escalated) WHERE escalated;   -- "Open Escalations"
CREATE INDEX IF NOT EXISTS requests_status_idx ON requests (status, created_at DESC);   -- was the "By Status" view
CREATE INDEX IF NOT EXISTS requests_requester_idx ON requests (requester_id, created_at DESC); -- "My Requests"
CREATE INDEX IF NOT EXISTS requests_no_idx ON requests (request_no);                    -- "By Request No"

CREATE TABLE IF NOT EXISTS request_assignees (           -- the multi-value Assignees field
  request_id uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users(id),
  PRIMARY KEY (request_id, user_id)
);

CREATE TABLE IF NOT EXISTS comments (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notes_unid char(32) UNIQUE NOT NULL,
  request_id uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  author_id  uuid REFERENCES users(id),
  body_html  text,
  created_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notes_unid  char(32) UNIQUE NOT NULL,
  request_id  uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  approver_id uuid REFERENCES users(id),
  decision    text CHECK (decision IN ('approved', 'rejected')),
  cost        numeric(12, 2),
  decided_at  timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  file_name  text NOT NULL,
  blob_path  text UNIQUE NOT NULL,      -- container path in Azure Blob Storage
  size_bytes integer NOT NULL,
  sha256     char(64) NOT NULL
);

-- Readers (read) and Authors (edit) fields, one row per name/group/role.
CREATE TABLE IF NOT EXISTS document_access (
  request_id     uuid NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  principal_type text NOT NULL CHECK (principal_type IN ('user', 'group', 'role')),
  principal      text NOT NULL,          -- user id (uuid as text), group name or role name
  access         text NOT NULL CHECK (access IN ('read', 'edit')),
  PRIMARY KEY (request_id, principal_type, principal, access)
);

-- Save/replication conflicts are NOT merged automatically: a person decides. They are parked here.
CREATE TABLE IF NOT EXISTS legacy_conflicts (
  notes_unid      char(32) PRIMARY KEY,
  original_unid   char(32) NOT NULL,
  raw_item_names  text[] NOT NULL,
  found_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS migration_runs (
  id          serial PRIMARY KEY,
  kind        text NOT NULL,             -- full | delta
  source_file text NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  stats       jsonb
);

CREATE TABLE IF NOT EXISTS migration_issues (
  id         serial PRIMARY KEY,
  run_id     integer REFERENCES migration_runs(id),
  notes_unid text,
  severity   text NOT NULL CHECK (severity IN ('error', 'warning', 'info')),
  code       text NOT NULL,
  detail     text NOT NULL
);

-- Every validation run and its result. The API waits for a PASSED run before it starts (Kubernetes init container).
CREATE TABLE IF NOT EXISTS validation_runs (
  id       serial PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now(),
  passed   boolean NOT NULL,
  failures integer NOT NULL,
  report   text NOT NULL
);

-- The COMS access control list (ACL), migrated from legacy/export/coms-acl.json.
-- Levels follow Notes: 0 No Access, 1 Depositor, 2 Reader, 3 Author, 4 Editor, 5 Designer, 6 Manager.
CREATE TABLE IF NOT EXISTS acl_entries (
  principal_type text NOT NULL CHECK (principal_type IN ('default', 'user', 'group')),
  principal      text NOT NULL,
  level          int  NOT NULL,
  PRIMARY KEY (principal_type, principal)
);

-- A user's effective ACL level, resolved the way Notes resolves it:
--   1. an entry for the person's own name wins, even when it is LOWER than their groups or -Default-
--      (so "No Access" for one person works);
--   2. otherwise the highest level among the groups they belong to;
--   3. otherwise -Default-.
CREATE OR REPLACE FUNCTION acl_level(p_user uuid) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    (SELECT a.level FROM acl_entries a JOIN users u ON a.principal_type = 'user' AND a.principal = u.notes_name WHERE u.id = p_user),
    (SELECT max(a.level) FROM acl_entries a JOIN user_groups g ON a.principal_type = 'group' AND a.principal = g.group_name WHERE g.user_id = p_user),
    (SELECT level FROM acl_entries WHERE principal_type = 'default'),
    0)
$$;

-- The authorization rule the API enforces (replaces Readers fields + ACL). A user sees a request if they have at
-- least Reader access to the app AND the request is not restricted, OR they are named in its Readers or Authors
-- fields (directly, through a group or through a role). As in Notes, a high ACL level alone (even Manager) does
-- not open a document whose Readers field does not name the user.
CREATE OR REPLACE FUNCTION can_read(p_user uuid, p_request uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT acl_level(p_user) >= 2 AND EXISTS (
    SELECT 1 FROM requests r
    WHERE r.id = p_request AND r.deleted_at IS NULL AND (
      NOT r.restricted
      OR EXISTS (SELECT 1 FROM document_access a WHERE a.request_id = r.id AND a.principal_type = 'user' AND a.principal = p_user::text)
      OR EXISTS (SELECT 1 FROM document_access a JOIN user_groups g ON g.group_name = a.principal
                 WHERE a.request_id = r.id AND a.principal_type = 'group' AND g.user_id = p_user)
      OR EXISTS (SELECT 1 FROM document_access a JOIN user_roles ur ON ur.role_name = a.principal
                 WHERE a.request_id = r.id AND a.principal_type = 'role' AND ur.user_id = p_user)
    )
  )
$$;
