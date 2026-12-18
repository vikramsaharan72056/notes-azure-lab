# COMS: legacy Lotus Notes application design

COMS (Complaint & Operations Management System) is the legacy application, `apps\coms.nsf`, in use since 2012.
Facility and operations staff raise requests, technicians comment, and managers approve costs.

In a real migration you build this inventory yourself in **Domino Designer**: open the database, list the
forms, views, agents and the ACL. That inventory is the "Discover" phase.

## Forms (the "schema" of each document type)

| Form | Purpose | Fields |
|---|---|---|
| **Request** | Main document: one complaint or work request | Subject, RequestNo, RequestType *(Category before 2016)*, Priority *(number 1–3 before 2016, text after)*, Status, Location, Requester, Assignees *(multi-value)*, TargetDate *(text, typed dd/mm/yyyy)*, DocReaders *(Readers field)*, FinanceReaders *(second Readers field, filled on cost-related requests, otherwise empty)*, DocAuthors *(Authors field)*, Escalated / EscalatedOn *(written by the EscalateOverdue agent)*, Body *(rich text)*, attachments |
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
and mails the requester's manager. Two things to notice when you rebuild it:
- The `Escalated` flags it wrote are data too. If the migration drops them, the new Function escalates (and
  e-mails managers about) every old overdue request again on its first run.
- The agent has a bug: `priority` is not reset for each document, so a document without a Priority item is
  judged with the previous document's priority. A rebuild should not copy that behaviour.
- It runs with the signer's rights. Documents whose Readers fields do not name the server or the signer are
  invisible to it and silently skipped (the classic reason to put `LocalDomainServers` in Readers fields).

### `OnSaveSetStatus`: runs when a document is saved
If Status is empty, sets it to "Open". Stamps `LastEditor = @UserName`.

## Security (ACL + Readers/Authors)

The ACL (access control list) is exported to `legacy/export/coms-acl.json`.

| Entry | ACL level | Roles |
|---|---|---|
| `-Default-` | Author | none |
| `Anonymous` | No Access | none |
| `LocalDomainServers` (server group) | Manager | none |
| `OpsTeam` (group) | Editor | none |
| `FacilitiesTeam` (group) | Author | none |
| `CN=John DSouza/OU=IT/O=Acme` | Manager | [Admin] |
| `CN=Meera Joshi/OU=Ops/O=Acme` | Reader | none |

- **Which entry applies:** an entry for the person's own name wins, even if it is lower than their groups.
  Otherwise the highest of their groups' levels applies, otherwise `-Default-`. Meera Joshi is in OpsTeam
  (Editor) but her own entry says Reader, so she is a Reader.
- **Readers fields (DocReaders, FinanceReaders):** if a document has any non-empty Readers field, ONLY the names,
  groups and roles listed in its Readers fields, plus those in its Authors fields, can see it. A high ACL level
  does not help (not even Manager). All Readers fields of a document are combined; an empty one restricts nothing.
  If a document has no non-empty Readers field, everyone with Reader access or above sees it.
- **Authors field (DocAuthors):** an ACL Author can edit only documents where they are listed. Editors and above
  edit everything they can see; Readers edit nothing, even if an Authors field names them.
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
