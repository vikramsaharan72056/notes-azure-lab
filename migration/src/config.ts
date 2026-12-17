import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const config = {
  root,
  exportDir: join(root, 'legacy', 'export'),
  // Local stand-ins (infra/docker-compose.yml). In Azure these come from Key Vault / app settings.
  databaseUrl: process.env.DATABASE_URL || 'postgres://iefms:iefms_local_pw@127.0.0.1:5450/iefms',
  // Azurite's well-known development account (public, documented by Microsoft; not a secret).
  blobConnection:
    process.env.AZURE_STORAGE_CONNECTION_STRING ||
    'DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;BlobEndpoint=http://127.0.0.1:10100/devstoreaccount1;',
  container: 'coms-attachments',
  // From the COMS ACL: who holds the [Admin] role.
  aclRoles: { Admin: ['CN=John DSouza/OU=IT/O=Acme'] } as Record<string, string[]>,
};
