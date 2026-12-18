# Validation report (2026-12-18T09:53:15.962Z)

Source: coms-full.dxl + coms-delta.dxl + deletions, names.json, coms-acl.json. Target: PostgreSQL (iefms) + Blob container `coms-attachments`.

**Result: ALL CHECKS PASSED**

| Result | Check | Detail |
|---|---|---|
| PASS | Request count | source 185 live, target 185 |
| PASS | Deletions applied | source 3 deletion stubs, target 3 soft-deleted |
| PASS | Comment count | source 225, target 225 (comments written in IEFMS after go-live are not counted) |
| PASS | Approval count | source 52, target 52 |
| PASS | Conflicts parked | source 2, target 2 |
| PASS | All documents migrated | 465 UNIDs found |
| PASS | Field round trips | 188 requests x 10 fields match the Notes values (converted back, not re-converted) |
| PASS | Attachments match the source | source 94 files, target 94 (115790 B); name, size and SHA-256 compared per file |
| PASS | Blob Storage returns the same bytes | 94 of 94 blobs downloaded and hashed |
| PASS | ACL levels follow the Notes rules | 9 users, own entry > highest group > -Default- (e.g. Meera Joshi: OpsTeam is Editor, her own entry Reader wins) |
| PASS | Readers-field documents still restricted | source 161, target 161 (empty Readers fields restrict nothing) |
| PASS | Readers and Authors entries match the source | 1004 entries on 188 requests |
| PASS | Named readers can read | every person named in a Readers field can open the document |
| PASS | Outsider cannot read restricted documents | Fatima Khan (HR) is refused all 107 restricted documents that do not name her |
| PASS | [Admin] role reads every restricted document | John DSouza: 161 of 161 |
| PASS | Doclinks re-pointed | 0 requests still contain links to Notes |
| PASS | Escalations carried over | 34 of 34 requests escalated by the Notes agent are escalated in IEFMS (no second e-mail) |

## Issues logged by the latest run (data problems found in the SOURCE)

| Severity | Code | Count |
|---|---|---|
| error | MISSING_SUBJECT | 1 |
| info | NO_READERS | 3 |
| info | LEGACY_FIELD | 2 |
| info | ACL_ENTRY_NOT_MIGRATED | 2 |
| info | EMPTY_READERS_FIELD | 1 |
| warning | USER_WITHOUT_MAILBOX | 1 |
