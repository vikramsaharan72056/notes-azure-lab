-- Phase 2 additions to the IEFMS schema (idempotent; applied when the API starts).
-- The migration (migration/src/schema.sql) owns the migrated security model: the ACL table, acl_level() and
-- can_read(). The API adds what only the new application needs.

-- New records created in IEFMS have no Notes UNID: the legacy key becomes optional.
ALTER TABLE comments ALTER COLUMN notes_unid DROP NOT NULL;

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

-- Outbox: the Function writes notifications here, in the same transaction as the escalation. A sender would deliver
-- them and set sent_at (Azure Communication Services e-mail or Microsoft Graph sendMail); that sender is not built
-- in this lab. Writing to a table first means a mail outage never loses an escalation.
CREATE TABLE IF NOT EXISTS notifications (
  id         bigserial PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  to_user_id uuid REFERENCES users(id),
  subject    text NOT NULL,
  body       text NOT NULL,
  sent_at    timestamptz
);
