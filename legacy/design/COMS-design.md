# COMS: legacy Lotus Notes application design

COMS (Complaint & Operations Management System) is the legacy application, `apps\coms.nsf`, in use since 2012.
Facility and operations staff raise requests, technicians comment, and managers approve costs.

In a real migration you build this inventory yourself in **Domino Designer**: open the database, list the
forms, views, agents and the ACL. That inventory is the "Discover" phase.

## Forms (the "schema" of each document type)

| Form | Purpose | Fields |
|---|---|---|
| **Request** | Main document: one complaint or work request | Subject, RequestNo, RequestType *(Category before 2016)*, Priority *(number 1–3 before 2016, text after)*, Status, Location, Requester, Assignees *(multi-value)*, TargetDate *(text, typed dd/mm/yyyy)*, DocReaders *(Readers field)*, DocAuthors *(Authors field)*, Body *(rich text)*, attachments |
| **Comment** | Response document under a Request | $REF *(parent UNID)*, From, Body *(rich text)* |
| **Approval** | Response document under a Request | $REF, Approver, Decision, Cost |

## Views (indexed lists the users open)

| View | Selection formula | Sorted by |
|---|---|---|
| By Status | `SELECT Form = "Request"` | Status, then created date |
| My Requests | `SELECT Form = "Request" & Requester = @UserName` | created date desc |
| Open Escalations | `SELECT Form = "Request" & @UpperCase(Status) = "OPEN" & Escalated = "1"` | Priority |
| By Request No | `SELECT Form = "Request"` | RequestNo |

Views become **SQL indexes + API list endpoints + UI pages** in the new system.

## Agents (business logic: these become Azure Functions)

### `EscalateOverdue`: scheduled daily at 06:00
See `EscalateOverdue.lss`. Finds open High-priority requests older than 7 days, sets `Escalated = "1"`
and mails the requester's manager.

### `OnSaveSetStatus`: runs when a document is saved
If Status is empty, sets it to "Open". Stamps `LastEditor = @UserName`.

## Security (ACL + Readers/Authors)

| Entry | ACL level | Roles |
|---|---|---|
| `-Default-` | Author | none |
| `OpsTeam` (group) | Editor | none |
| `FacilitiesTeam` (group) | Author | none |
| `CN=John DSouza/OU=IT/O=Acme` | Manager | [Admin] |
| `Anonymous` | No Access | none |

- **Readers field (DocReaders):** ONLY the listed names, groups and roles can see that document,
  regardless of ACL. If a document has no Readers field, everyone with ACL access sees it.
- **Authors field (DocAuthors):** an ACL "Author" can edit only documents where they are listed.
- Roles such as `[Admin]` are granted per ACL entry.

Losing Readers-field security during a migration is the most serious migration bug: confidential
documents become visible to everyone. The validation step checks for it explicitly.

## Target system: IEFMS on Azure

| Notes | IEFMS (Azure) |
|---|---|
| NSF documents | Azure Database for PostgreSQL / Azure SQL tables |
| Rich text | Sanitised HTML column |
| Attachments | Azure Blob Storage container `coms-attachments` |
| Readers/Authors + ACL | Microsoft Entra ID groups + `document_access` table checked by the API |
| Agents | Azure Functions (timer trigger for EscalateOverdue) |
| Views | SQL indexes + REST endpoints + React pages |
| Notes client | React web app |
