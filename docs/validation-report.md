# Validation report (2026-12-18T02:28:56.360Z)

Source: coms-full.dxl + coms-delta.dxl + deletions. Target: PostgreSQL (iefms) + Blob container `coms-attachments`.

**Result: ALL CHECKS PASSED**

| Result | Check | Detail |
|---|---|---|
| PASS | Request count | source 185 live, target 185 |
| PASS | Deletions applied | source 3 deletion stubs, target 3 soft-deleted |
| PASS | Comment count | source 225, target 225 |
| PASS | Approval count | source 52, target 52 |
| PASS | Conflicts parked | source 2, target 2 |
| PASS | All documents migrated | 465 UNIDs found |
| PASS | Field checksums | 188 requests match field by field |
| PASS | Attachment count and bytes | source 94 files / 115790 B, target 94 / 115790 B |
| PASS | Attachment integrity (SHA-256 from Blob Storage) | 94 of 94 blobs verified |
| PASS | Readers-field documents still restricted | source 161, target 161 |
| PASS | Restricted documents have reader entries | 0 restricted without any reader |
| PASS | Outsider cannot read restricted docs | Fatima Khan (HR) sees none she is not named on |
| PASS | [Admin] role reads every restricted doc | 161 of 161 |
| PASS | Doclinks re-pointed | 0 requests still contain links to Notes |

## Issues logged by the latest run (data problems found in the SOURCE)

| Severity | Code | Count |
|---|---|---|
| error | MISSING_SUBJECT | 1 |
| info | NO_READERS | 3 |
| info | LEGACY_FIELD | 2 |
| warning | USER_WITHOUT_MAILBOX | 1 |
