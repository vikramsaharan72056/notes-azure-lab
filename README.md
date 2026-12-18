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

## Phase 3: containers, Kubernetes, CI/CD (done)

```
api/Dockerfile          multi-stage: tsc build, then node:24-alpine with prod deps only, non-root, healthcheck
web/Dockerfile          Vite build served by nginx; nginx proxies /api to the API (one origin, no CORS)
functions/Dockerfile    the official Azure Functions runtime image (mcr.microsoft.com/azure-functions/node:4-node22)
migration/Dockerfile    the migration as a one-shot job: full load -> delta -> validation (exit 1 blocks go-live)
deploy/docker-compose.yml   the whole system + Prometheus + Grafana, self-contained (own volumes)
deploy/k8s/                 kustomize: StatefulSet, Deployments, Job, Services, ConfigMap, Secret, PodDisruptionBudget
.github/workflows/ci.yml    test -> terraform validate -> build images -> deploy to kind -> smoke test -> push to GHCR
```

**Everything in Docker Compose**

```bash
docker compose -f deploy/docker-compose.yml up -d --build
# UI http://localhost:8090   API http://localhost:4110   Function http://localhost:7080
# Prometheus http://localhost:9095   Grafana http://localhost:3300 (admin / admin)
curl -X POST "http://localhost:7080/api/escalateOverdueNow?code=local-dev-function-key"   # 401 without the key
```

The `migrate` service must finish successfully (`service_completed_successfully`) before the API and the Function start:
the same gate as a real cut-over.

**Kubernetes (kind = a real cluster inside Docker)**

```bash
kind create cluster --config deploy/k8s/kind-cluster.yaml
docker compose -f deploy/docker-compose.yml build
for i in migrate api web functions; do kind load docker-image iefms/$i:local --name iefms; done
kubectl apply -k deploy/k8s
kubectl -n iefms wait --for=condition=complete job/migrate --timeout=600s
kubectl -n iefms get pods                       # UI on http://localhost:8096
kubectl -n iefms rollout restart deploy/api     # zero-downtime release (measured: 159 requests, 0 failed)
```

| Kubernetes object | Why |
|---|---|
| `Job` migrate | runs once; a failed validation fails the Job (`backoffLimit`), nothing else starts |
| init container on the API | waits for a finished row in `migration_runs`, so pods never serve an empty database |
| `Deployment` api / web, 2 replicas | `maxUnavailable: 0` rolling updates; readiness probe on `/health` gates traffic |
| `PodDisruptionBudget` | node maintenance can't take both API pods down |
| `Deployment` functions, 1 replica, `Recreate` | the timer must fire once, not once per pod |
| `StatefulSet` postgres + PVC | stable storage locally; in Azure the database is a managed service, not a pod |
| `ConfigMap` / `Secret` (kustomize generators) | config out of the image; hashed names roll pods when values change. In AKS: Key Vault via the CSI driver |
| security context | non-root, no privilege escalation, read-only root filesystem for the API |

## Phase 4: Azure with Terraform, monitoring (done)

`infra/terraform/` describes the production target (validated with `terraform validate`; `apply` needs an Azure subscription):

| Local stand-in | Azure resource |
|---|---|
| postgres container | Azure Database for PostgreSQL Flexible Server 16 + `iefms` database |
| azurite | Storage account (versioning, soft delete, TLS 1.2, no public blobs) + `coms-attachments` container |
| api / web containers | Azure Container Apps: web public, API internal-only ingress, HTTP autoscaling 1-5 |
| migrate job | Container Apps Job, manual trigger, no retries |
| functions container | Linux Function App on the consumption plan, Node 22 |
| `.env` / k8s Secret | Key Vault (RBAC); apps read secrets through a user-assigned managed identity; the Function uses `@Microsoft.KeyVault(...)` references |
| Prometheus / logs | Log Analytics workspace + Application Insights |

```bash
cd infra/terraform
terraform init && terraform plan -var image_tag=<git sha>
terraform apply ...
az containerapp job start -n $(terraform output -raw migrate_job_name) -g $(terraform output -raw resource_group)
```

**Monitoring** (`deploy/observability/`): Prometheus scrapes the API's `/metrics`; Grafana loads the *IEFMS API*
dashboard automatically (request rate, p50/p95/p99 latency, 5xx ratio, refusals by security rule, memory, event loop lag).
Alert rules: API down, 5xx above 5%, p95 above 1 s, and a spike in `iefms_access_denied_total`: after a migration,
a sudden rise in refused reads usually means a broken Readers mapping (or someone probing).
