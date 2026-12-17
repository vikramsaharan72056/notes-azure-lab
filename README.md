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

## Roadmap (next phases)

- **Phase 2: the app.** Node.js API (enforces `can_read`), sign-in with roles like Entra ID, a React UI (lists = the old views),
  and `EscalateOverdue` rebuilt as an **Azure Function** (timer trigger, runs locally with Azure Functions Core Tools).
- **Phase 3: DevOps.** Dockerfiles, Kubernetes (local cluster with kind: deployment, service, ingress, configmap/secret,
  rolling update), GitHub Actions CI (test → build image → deploy).
- **Phase 4: cloud + operations.** Terraform for the Azure resources (resource group, PostgreSQL, storage account, container app or AKS,
  Key Vault), Prometheus + Grafana dashboards, logs to ELK.
