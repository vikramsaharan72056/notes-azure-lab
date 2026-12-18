/**
 * Links IEFMS users to their Microsoft Entra ID accounts by storing each person's Entra object ID (oid).
 * The API matches every sign-in on that ID, never on the e-mail address.
 *
 * Input: the tenant's user list, exported once by an administrator with the Azure CLI:
 *   az ad user list --query "[].{userPrincipalName:userPrincipalName, mail:mail, id:id}" -o json > entra-users.json
 *
 *   npm run link-entra -- entra-users.json            (shows what it would do)
 *   npm run link-entra -- entra-users.json --apply    (writes users.entra_oid)
 *
 * E-mail is used to match exactly once, here, and a person reviews the result before --apply.
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { config } from './config.js';

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error('usage: npm run link-entra -- <entra-users.json> [--apply]');
  process.exit(2);
}
const apply = flag === '--apply';
const entra: { userPrincipalName?: string; mail?: string | null; id: string }[] = JSON.parse(readFileSync(file, 'utf8'));
const db = new pg.Client({ connectionString: config.databaseUrl });
await db.connect();

const rows: { user: string; result: string }[] = [];
for (const u of (await db.query('SELECT id, display_name, email FROM users WHERE email IS NOT NULL ORDER BY display_name')).rows) {
  const email = u.email.toLowerCase();
  const hits = entra.filter((e) => e.mail?.toLowerCase() === email || e.userPrincipalName?.toLowerCase() === email);
  if (hits.length !== 1) {
    rows.push({ user: u.display_name, result: hits.length ? `AMBIGUOUS (${hits.length} accounts): fix by hand` : 'NOT FOUND in Entra ID' });
    continue;
  }
  if (apply) await db.query('UPDATE users SET entra_oid = $1 WHERE id = $2', [hits[0].id, u.id]);
  rows.push({ user: u.display_name, result: `${apply ? 'linked' : 'would link'} to ${hits[0].id}` });
}
console.table(rows);
if (!apply) console.log('Nothing written. Re-run with --apply after checking the list.');
await db.end();
