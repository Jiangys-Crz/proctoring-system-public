import { prisma } from '../src/lib/db';
import { auditDesktopReleaseOrphans } from '../src/lib/desktop-releases';
import { auditStorageOrphans } from '../src/lib/storage-orphan-audit';

const args = process.argv.slice(2);
if (args.some(arg => arg !== '--apply')) throw new Error('Usage: audit-storage-orphans [--apply]');
const apply = args.includes('--apply');
try {
  const media = await auditStorageOrphans({ apply });
  const installers = await auditDesktopReleaseOrphans({ apply });
  console.log(JSON.stringify({ mode: apply ? 'enqueue' : 'audit', media, installers }, null, 2));
} finally {
  await prisma.$disconnect();
}
