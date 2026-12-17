# COMS to IEFMS: Lotus Notes (Domino) to Azure migration

Migration of **COMS**, a Lotus Notes (Domino) correspondence and operations application, to **IEFMS**, a web
application on Azure services. It covers the whole path: DXL extraction, transformation of Notes data and security,
loading into PostgreSQL and Blob Storage, reconciliation, the delta cut-over, the rebuilt application, and its
deployment and operations. Everything runs locally, with stand-ins for the Azure services.

```
legacy/                       THE OLD WORLD
  design/COMS-design.md       forms, views, agents, ACL of the Notes app (read this first)
  design/EscalateOverdue.lss  a LotusScript agent (to be rebuilt as an Azure Function)
  generate-coms.ts            writes the DXL exports below
  export/coms-full.dxl        full export: 448 Notes documents (requests, comments, approvals, conflicts)
  export/coms-delta.dxl       what changed after the full export (for the cut-over)
  export/names.json           the Notes directory: people and groups

migration/src/                THE MIGRATION
  dxl.ts        EXTRACT     parse DXL document by document
  transform.ts  TRANSFORM   Notes values -> clean values (dates, names, status, rich text, security)
  run.ts        LOAD        PostgreSQL rows + Blob Storage files, idempotent, full or delta
  validate.ts   VALIDATE    source vs target reconciliation -> docs/validation-report.md
  schema.sql    TARGET      the IEFMS data model + the can_read() security rule

infra/docker-compose.yml      local stand-ins: PostgreSQL (= Azure Database for PostgreSQL), Azurite (= Azure Blob Storage)
```

## Run it

```bash
npm install
npm run legacy:generate     # create the Notes exports
npm run infra:up            # PostgreSQL on 5450, Azurite blob on 10100
npm run migrate             # full load
npm run validate            # 14 checks, report in docs/validation-report.md
npm run migrate:delta       # the cut-over: changes + deletions since the full export
npm run validate
npm test                    # unit tests for the transform rules
```

Look at the data: `docker exec -it notes-azure-lab-postgres-1 psql -U iefms -d iefms`

```sql
SELECT request_no, subject, status, priority, restricted FROM requests ORDER BY created_at DESC LIMIT 10;
SELECT severity, code, count(*) FROM migration_issues WHERE run_id = (SELECT max(id) FROM migration_runs) GROUP BY 1,2;
SELECT * FROM legacy_conflicts;
-- who can read a request? (the Readers field, now in SQL)
SELECT u.display_name, can_read(u.id, r.id) FROM users u, (SELECT id FROM requests WHERE restricted LIMIT 1) r;
```

## Notes concepts and how they are handled

| Concept | Where | How it is handled |
|---|---|---|
| Notes is a **document store** | `coms-full.dxl` | No fixed schema: two documents of the same form can have different fields |
| **Schema drift** | `toRequest()` | `Category` before 2016, `RequestType` after; Priority number vs text |
| **Multi-value fields** | `request_assignees` | A textlist becomes a child table |
| **Notes names** | `names.json`, `userId()` | `CN=…/OU=…/O=…` must map to real accounts (Entra ID); leavers have none |
| **Rich text + doclinks** | `richTextToHtml()`, `relinkDoclinks()` | Converted to HTML; links re-pointed to new IDs after everything is loaded |
| **Attachments** | `run.ts` → Blob Storage | Stored by path `<unid>/<n>-<name>`; duplicates and empty files handled; SHA-256 recorded |
| **Readers/Authors + ACL** | `document_access`, `can_read()` | The most dangerous part: lose it and confidential documents leak. Authors also grant read |
| **Response documents** | `$REF` → foreign keys | Load parents before children; orphans are reported |
| **Save conflicts** | `legacy_conflicts` | Never merged by code; a business owner decides |
| **Idempotency** | `ON CONFLICT (notes_unid)` | Rehearse the migration many times without duplicates |
| **Cut-over** | `migrate:delta` | Full load early → freeze Notes read-only → final delta → switch users |
| **Reconciliation** | `validate.ts` | Counts, per-field checksums, blob hashes, security tests; exit 1 gates the go-live |

## Phase 2: the new application (done)

```
api/        Node.js + Express API (TypeScript)       http://localhost:4100   (health, metrics, /api/...)
web/        React + Vite UI                           http://localhost:5190
functions/  Azure Functions app (Node v4 model)       http://localhost:7072   EscalateOverdue: timer + HTTP trigger
```

Run (with `npm run infra:up` and the migration loaded):

```bash
cd api && npm install && npm start                 # API, applies schema-phase2.sql on start
cd web && npm install && npm run dev               # UI; sign in as any person (dev sign-in)
cd functions && npm install && npm start           # Functions host (Core Tools)
curl -X POST http://localhost:7072/api/escalateOverdueNow   # run the agent now
cd api && npm test        # 8 security tests (Readers, Authors, ACL levels, escaping)
cd functions && npm test  # 2 escalation tests (inside a rolled-back transaction)
```

If `npm start` in `functions/` says the Core Tools binary is missing, unzip
`node_modules/azure-functions-core-tools/bin/Azure.Functions.Cli.win-x64.*.zip` into that same `bin` folder
(the npm wrapper's own unpacking is unreliable on Windows).

| Notes | IEFMS | Where |
|---|---|---|
| Sign-in with Notes ID | Microsoft **Entra ID** token (`oid`, `preferred_username`, `groups`, `roles` claims). Dev mode issues tokens with the same claims | `api/src/auth.ts` |
| ACL levels (Reader/Author/Editor/Manager) | `acl_entries` + `acl_level()` | `api/src/schema-phase2.sql` |
| Readers field | `can_read()` on every query; hidden records answer **404, not 403** (don't reveal they exist) | `api/src/app.ts` |
| Authors field | `can_edit()`: Editors edit everything they can read; Authors only where named | `schema-phase2.sql` |
| Views | `GET /api/requests?view=status\|mine\|escalations\|number` + SQL indexes | `api/src/app.ts` |
| Rich text in the Notes client | HTML rendered with **DOMPurify** (never trust migrated HTML) | `web/src/App.tsx` |
| Doclinks | `/requests/<id>` links opened inside the app | `web/src/App.tsx` |
| `$UpdatedBy`, revisions | `audit_log` table | `app.ts` |
| Scheduled agent | **Azure Function**, timer trigger, set-based SQL, idempotent, `FOR UPDATE SKIP LOCKED` | `functions/src/escalate.ts` |
| Agent sends mail | **Outbox** table `notifications` written in the same transaction | `escalate.ts` |
| Server log | `/metrics` for Prometheus (`iefms_access_denied_total`, request durations) | `app.ts` |

**Timer time zones (a real gotcha).** NCRONTAB has six fields (seconds first). In Azure a function app runs in **UTC**
unless the plan supports `WEBSITE_TIME_ZONE`, so `0 30 0 * * *` = 06:00 IST. Locally, Core Tools on Windows uses
**your PC's** time zone, so the same schedule shows as 00:30 IST. Always check the "next 5 occurrences" the host prints.

## Roadmap (next phases)

- **Phase 3: DevOps.** Dockerfiles, Kubernetes (local cluster with kind: deployment, service, ingress, configmap/secret,
  rolling update), GitHub Actions CI (test → build image → deploy).
- **Phase 4: cloud + operations.** Terraform for the Azure resources (resource group, PostgreSQL, storage account, container app or AKS,
  Key Vault), Prometheus + Grafana dashboards, logs to ELK.
