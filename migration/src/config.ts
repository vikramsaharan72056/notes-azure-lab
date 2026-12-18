import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Settings come from the environment only: no connection strings or keys in code. */
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Locally, run through the npm scripts (they load .env.development).`);
  return value;
}

export const config = {
  root,
  exportDir: join(root, 'legacy', 'export'),
  // Local: .env.development (the lab's containers). Azure: Key Vault, through the job's managed identity.
  databaseUrl: required('DATABASE_URL'),
  blobConnection: required('AZURE_STORAGE_CONNECTION_STRING'),
  container: 'coms-attachments',
};
