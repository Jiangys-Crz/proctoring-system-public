import { readFile, stat } from 'node:fs/promises';
import { prisma } from '../src/lib/db';
import { importNativeProblems } from '../src/lib/native-problems';
import { MAX_HYDRO_MIGRATION_ZIP_BYTES, readHydroProblemPackage } from '../src/lib/native-problem-package';

async function main() {
  const [archive, flag, domain, ...rest] = process.argv.slice(2);
  if (!archive || rest.length || (flag && (flag !== '--legacy-domain' || !domain || domain.length > 100))) {
    throw new Error('用法：tsx scripts/import-hydro-problems.ts <ZIP 路径> [--legacy-domain <旧题库域>]');
  }
  if ((await stat(archive)).size > MAX_HYDRO_MIGRATION_ZIP_BYTES) throw new Error('题包超过 128 MiB');
  const problems = await readHydroProblemPackage(await readFile(archive), MAX_HYDRO_MIGRATION_ZIP_BYTES);
  console.log(JSON.stringify({ count: problems.length, problems: await importNativeProblems(problems, domain) }));
}

main().catch(error => { console.error(error instanceof Error ? error.message : '题包迁移失败'); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
