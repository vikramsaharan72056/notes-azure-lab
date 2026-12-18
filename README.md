# COMS to IEFMS: Lotus Notes (Domino) to Azure migration

This repository moves **COMS** (Complaint & Operations Management System), a facility-requests application built in
Lotus Notes, to **IEFMS**, a web application on Microsoft Azure. COMS is a made-up example, but its data has the
problems real Notes data has. The repository covers the whole path:

1. reading the Notes data out of a DXL export (DXL = Domino XML, the XML format Notes exports to),
2. converting the data and its security rules,
3. loading it into PostgreSQL and Azure Blob Storage,
4. proving the result is complete and correct (reconciliation),
5. the final "delta" load on cut-over day,
6. the rebuilt application, and how it is deployed and monitored.

Everything runs on one machine, with local stand-ins for the Azure services.

```
legacy/                       THE OLD WORLD (Lotus Notes)
  design/COMS-design.md       forms, views, agents and access list of the Notes app (read this first)
  design/EscalateOverdue.lss  a LotusScript agent (rebuilt here as an Azure Function)
  generate-coms.ts            writes the exports below
  export/coms-full.dxl        full export: 448 Notes documents (requests, comments, approvals, conflicts)
  export/coms-delta.dxl       what changed after the full export (for the cut-over)
  export/names.json           the Notes directory: people and groups
  export/coms-acl.json        the database's access control list (ACL)

migration/src/                THE MIGRATION
  dxl.ts        EXTRACT     streams the DXL file document by document (memory does not grow with the file)
  transform.ts  TRANSFORM   Notes values -> clean values (dates, names, status, rich text, security)
  run.ts        LOAD        PostgreSQL rows + Blob Storage files; idempotent; one transaction per document
  validate.ts   VALIDATE    source vs target, 17 checks -> docs/validation-report.md
  link-entra.ts             links people to their Microsoft Entra ID accounts (by object ID)
  schema.sql    TARGET      the data model, the ACL, and the can_read() security rule

infra/docker-compose.yml      local stand-ins: PostgreSQL (for Azure Database for PostgreSQL), Azurite (for Azure Blob Storage)
```

## Run it

```bash
npm install
npm run legacy:generate     # create the Notes exports
npm run infra:up            # PostgreSQL on 5450, Azurite (blob storage) on 10100
npm run migrate             # full load
npm run validate            # 17 checks, report in docs/validation-report.md
npm run migrate:delta       # the cut-over: changes + deletions since the full export
npm run validate
npm test                    # unit tests for the transform rules
```

Connection settings come only from the environment. For local work the npm scripts load `.env.development`
(the lab's local containers and Azurite's published development key); it never goes into an image, and in Azure
the values come from Key Vault.

Look at the data: `docker exec -it notes-azure-lab-postgres-1 psql -U iefms -d iefms`

```sql
SELECT request_no, subject, status, priority, restricted, escalated FROM requests ORDER BY created_at DESC LIMIT 10;
SELECT severity, code, count(*) FROM migration_issues WHERE run_id = (SELECT max(id) FROM migration_runs) GROUP BY 1,2;
SELECT * FROM legacy_conflicts;
-- who can read a request? (the Readers field, now in SQL)
SELECT u.display_name, acl_level(u.id), can_read(u.id, r.id) FROM users u, (SELECT id FROM requests WHERE restricted LIMIT 1) r;
```

## Notes concepts and how they are handled

| Notes concept | Where | How it is handled |
|---|---|---|
| A **document store** | `coms-full.dxl` | No fixed schema: two documents of the same form can have different fields |
| **Schema drift** | `toRequest()` | `Category` before 2016, `RequestType` after; Priority a number (1-3) before, text after |
| **Multi-value fields** | `request_assignees` | A list field becomes a child table |
| **Notes names** | `names.json`, `userId()` | `CN=Ravi Kumar/OU=Ops/O=Acme` must map to real accounts; people who left have none (logged) |
| **Rich text + doclinks** | `richTextToHtml()`, `relinkDoclinks()` | Converted to HTML; links to other documents re-pointed to the new records after everything is loaded |
| **Attachments** | `run.ts` -> Blob Storage | Stored as `<unid>/<n>-<name>`; duplicate names and empty files handled; SHA-256 hash recorded |
| **ACL** (access control list) | `acl_entries`, `acl_level()` | Levels No Access to Manager. Resolved as Notes does: a person's own entry wins, then their highest group, then `-Default-` |
| **Readers / Authors fields** | `document_access`, `can_read()` | The most dangerous part: get it wrong and confidential documents leak. All Readers fields of a document count; an empty one restricts nothing; names in Authors fields can read too |
| **Response documents** | `$REF` -> foreign keys | Parents load before children; orphans are reported |
| **Save conflicts** | `legacy_conflicts` | Never merged by code; a business owner decides |
| **Agent state** | `escalated` column | The agent's `Escalated` flag is migrated, so the new Function does not e-mail managers about the same requests again |
| **Idempotency** | `ON CONFLICT (notes_unid)` | The migration can be rehearsed many times without duplicates; each document is one transaction |
| **Cut-over** | `migrate:delta` | Full load early -> make Notes read-only -> final delta -> validate -> switch users |
| **Reconciliation** | `validate.ts` | See below; exit code 1 stops the go-live |

**How the validation works.** It reads the Notes exports again and compares them with the database and Blob Storage,
without reusing the migration's transform code. Copied values are compared as they are. Converted values are converted
*back*: a stored date is written as dd/mm/yyyy again and must equal what the user typed in Notes. So a bug in the
transform (try swapping day and month in `typedDate()`) fails the validation instead of being repeated by it. The 17
checks: counts, deletions, conflicts, every document present, ten fields per request, attachments (name, size and hash
per file, and every file downloaded back from storage), ACL levels against the Notes rules, restricted documents,
every Readers/Authors entry, "everyone named can read", "an outsider cannot", the `[Admin]` role, doclinks, and the
agent's escalations. Each run is stored in `validation_runs`; the API in Kubernetes starts only after a passed one.

## Phase 2: the new application

```
api/        Node.js + Express API (TypeScript)       http://localhost:4100   (health, metrics, /api/...)
web/        React + Vite user interface               http://localhost:5190
functions/  Azure Functions app (Node.js v4 model)    http://localhost:7072   EscalateOverdue: timer + HTTP trigger
```

Run (with `npm run infra:up` and the migration loaded):

```bash
cd api && npm install && npm start                 # API, applies schema-phase2.sql on start
cd web && npm install && npm run dev               # UI; sign in as any person (development sign-in)
cd functions && npm install && npm start           # Functions host (Core Tools)
curl -X POST http://localhost:7072/api/escalateOverdueNow   # run the agent now
cd api && npm test        # 10 security tests (Readers, Authors, ACL levels, escaping)
cd functions && npm test  # 2 escalation tests (inside a rolled-back transaction)
```

If `npm start` in `functions/` says the Core Tools binary is missing, unzip
`node_modules/azure-functions-core-tools/bin/Azure.Functions.Cli.win-x64.*.zip` into that same `bin` folder
(the npm wrapper's own unpacking is unreliable on Windows).

| Notes | IEFMS | Where |
|---|---|---|
| Sign-in with a Notes ID file | **Microsoft Entra ID** sign-in in the browser (MSAL, the Microsoft Authentication Library). The API checks the token's signature, issuer and audience, and matches the person on their Entra **object ID** (`oid`), never on the e-mail address | `web/src/auth.ts`, `api/src/auth.ts` |
| (no equivalent) | Development sign-in: pick a person; tokens carry the same claims. `AUTH_MODE` must be set explicitly in production: a missing or misspelt value stops the API instead of falling back to it | `api/src/auth.ts` |
| ACL levels and roles | `acl_entries`, `acl_level()`, `user_roles` (migrated from `coms-acl.json`) | `migration/src/schema.sql` |
| Readers fields | `can_read()` on every query; a hidden record answers **404, not 403** (403 would confirm it exists) | `api/src/app.ts` |
| Authors fields | `can_edit()`: Editors edit everything they can read; Authors only where named; Readers never | `api/src/schema-phase2.sql` |
| Views | `GET /api/requests?view=status\|mine\|escalations\|number` + SQL indexes | `api/src/app.ts` |
| Rich text in the Notes client | HTML rendered through **DOMPurify** (never trust HTML that came from another system), plus a strict Content Security Policy | `web/src/App.tsx`, `web/nginx.conf.template` |
| Doclinks | `/requests/<id>` links opened inside the app | `web/src/App.tsx` |
| `$UpdatedBy`, revisions | `audit_log`, written in the same transaction as the change | `api/src/app.ts` |
| Scheduled agent | **Azure Function**, timer trigger, one set-based SQL statement, idempotent, `FOR UPDATE SKIP LOCKED` | `functions/src/escalate.ts` |
| Agent sends mail | **Outbox** table `notifications`, written in the same transaction. The sender that delivers them (Azure Communication Services e-mail or Microsoft Graph) is not built here | `escalate.ts` |
| Server log | `/metrics` for Prometheus (`iefms_access_denied_total`, request durations) | `app.ts` |

People are linked to Entra ID once, before go-live: an administrator exports the tenant's users
(`az ad user list --query "[].{userPrincipalName:userPrincipalName, mail:mail, id:id}" -o json > entra-users.json`),
then `npm run link-entra -- entra-users.json` shows the matches and `--apply` stores each person's object ID.

**Timer time zones (a real gotcha).** NCRONTAB, the schedule format, has six fields with seconds first. Azure runs
timers on Linux plans in **UTC** (`WEBSITE_TIME_ZONE` is not supported there), so `0 30 0 * * *` = 06:00 IST. Locally,
Core Tools on Windows uses **your PC's** time zone, so the same schedule shows as 00:30 IST. Always check the
"next 5 occurrences" the host prints.

## Phase 3: containers, Kubernetes, CI/CD

```
api/Dockerfile          multi-stage: TypeScript build, then node:24-alpine with production dependencies only, non-root
web/Dockerfile          Vite build served by nginx; nginx proxies /api to the API (one origin, no CORS needed)
functions/Dockerfile    the official Azure Functions runtime image (mcr.microsoft.com/azure-functions/node:4-node22)
migration/Dockerfile    the migration as a one-shot job: full load -> delta -> validation (exit 1 blocks go-live)
deploy/docker-compose.yml   the whole system + Prometheus + Grafana, self-contained (own volumes)
deploy/k8s/                 kustomize: StatefulSet, Deployments, Job, Services, ConfigMap, Secret, PodDisruptionBudget
.github/workflows/ci.yml    tests -> terraform validate -> build + scan images -> deploy to kind -> smoke test -> push to GHCR
```

(CI/CD = continuous integration / continuous delivery; GHCR = GitHub Container Registry; kind = Kubernetes in Docker.)

**Everything in Docker Compose**

```bash
docker compose -f deploy/docker-compose.yml up -d --build
# UI http://localhost:8090   API http://localhost:4110   Function http://localhost:7080
# Prometheus http://localhost:9095   Grafana http://localhost:3300 (admin / admin)
curl -X POST "http://localhost:7080/api/escalateOverdueNow?code=local-dev-function-key"   # 401 without the key
```

The `migrate` service must finish successfully (`service_completed_successfully`) before the API and the Function start:
the same gate as a real cut-over.

**Kubernetes (kind: a real cluster inside Docker)**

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
| `Job` migrate | runs once, no automatic retry (`backoffLimit: 0`): a failure is looked at by a person; re-running is safe |
| init container on the API | waits until the **latest validation run passed**, so pods never serve a load that failed its checks |
| `Deployment` api / web, 2 replicas | `maxUnavailable: 0` rolling updates; a readiness probe on `/health` decides when a pod gets traffic |
| `PodDisruptionBudget` | node maintenance cannot take both API pods down at once |
| `Deployment` functions, 1 replica, `Recreate` | the timer must fire once, not once per pod |
| `StatefulSet` postgres + volume | stable storage locally; in Azure the database is a managed service, not a pod |
| `ConfigMap` / `Secret` (kustomize generators) | configuration outside the image; a change of value renames them, which restarts the pods. In AKS (Azure Kubernetes Service): Key Vault through the Secrets Store CSI driver |
| security context | non-root, no privilege escalation, read-only root filesystem for the API |

CI also scans every image with Trivy for known vulnerabilities (reported, not yet blocking), and the smoke test checks
through the web proxy that Fatima sees fewer requests than John and gets **404** for one she may not see.

## Phase 4: Azure with Terraform, monitoring

`infra/terraform/` describes the production target. CI runs `terraform validate`; it has not been applied, because
`plan` and `apply` need an Azure subscription.

| Local stand-in | Azure resource |
|---|---|
| postgres container | Azure Database for PostgreSQL Flexible Server 16, **private**: no public endpoint, inside the virtual network (delegated subnet + private DNS zone) |
| azurite | Storage account (versioning, soft delete, TLS 1.2, no public blobs) + `coms-attachments` container |
| api / web containers | Azure Container Apps in the virtual network: web public, API internal-only, HTTP autoscaling 1-5 |
| migrate job | Container Apps Job, manual trigger, no retries |
| functions container | Function App on the **Flex Consumption** plan (Node 22) with virtual network integration. (The classic Linux Consumption plan cannot reach a private network, and Microsoft retires it on 30 September 2028.) |
| `.env` / k8s Secret | Key Vault (RBAC); apps read secrets through managed identities; the Function uses `@Microsoft.KeyVault(...)` references |
| dev sign-in | Microsoft Entra ID: two app registrations (API and web), passed in as variables |
| Prometheus / logs | Log Analytics workspace + Application Insights |

```bash
cd infra/terraform
cp terraform.tfvars.example terraform.tfvars      # fill in the Entra ID app registration IDs
terraform init && terraform plan -var image_tag=<git sha>
terraform apply ...
az containerapp job start -n $(terraform output -raw migrate_job_name) -g $(terraform output -raw resource_group)
```

**Monitoring** (`deploy/observability/`): Prometheus collects the API's `/metrics` every 15 seconds; Grafana loads the
*IEFMS API* dashboard automatically (request rate, p50/p95/p99 latency, 5xx error ratio, refusals by security rule,
memory, event loop lag). Alert rules: API down, 5xx errors above 5%, p95 latency above 1 second, and a spike in
`iefms_access_denied_total`: after a migration, a sudden rise in refused reads usually means a broken Readers
mapping (or someone probing). The rules are evaluated and visible in Prometheus; sending them somewhere (Alertmanager
to e-mail or Teams) is not set up.
