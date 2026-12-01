import { z } from 'zod';
import { normalizeReactionOrganizationName, REACTION_BRANDING_ORGANIZATION_LIMIT } from './reaction-branding-contract';

const base = (process.env.CWNUPAA_EXTERNAL_API_BASE || 'https://www.example.org/api').replace(/\/+$/, '') + '/';
const id = z.number().int().positive().safe();
const name = z.string().trim().min(1).max(200);
const university = z.object({ universityId: id, universityName: name, logoFileId: id.nullable() });
const school = z.object({ schoolId: id, universityId: id, schoolName: name, logoFileId: id.nullable() });
export type AssociationOrganization = {
  kind: 'university' | 'school';
  sourceId: number;
  fileId: number;
  name: string;
  universityName: string;
  requiresContext: boolean;
};

// The official API publishes immutable numeric file IDs. Construct every URL locally.
async function request(path: string, maxBytes: number, fetcher: typeof fetch) {
  const response = await fetcher(base + path, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20000) });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('协会官网响应无效或超过大小限制');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) { await reader.cancel(); throw new Error('协会官网响应过大'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return { bytes: Buffer.concat(chunks, size), type: response.headers.get('content-type')?.split(';')[0].toLowerCase() };
}

async function directoryRows<T extends z.ZodTypeAny>(path: string, schema: T, fetcher: typeof fetch): Promise<z.output<T>[]> {
  const { bytes } = await request(path, 2 * 1024 ** 2, fetcher);
  return z.object({ code: z.literal(200), data: z.array(schema).max(10000) }).parse(JSON.parse(bytes.toString('utf8'))).data;
}

// Wait for every started operation on failure, including any writes that need cleanup.
export async function inBatches<T, R>(items: T[], action: (item: T) => Promise<R>) {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += 4) {
    const batch = await Promise.allSettled(items.slice(i, i + 4).map(action));
    for (const result of batch) {
      if (result.status === 'rejected') throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}

export async function readAssociationOrganizations(fetcher: typeof fetch = fetch): Promise<AssociationOrganization[]> {
  const universities = await directoryRows('common/universities', university, fetcher);
  if (new Set(universities.map(item => item.universityId)).size !== universities.length) throw new Error('官网学校编号重复');
  const groups = await inBatches(universities, async uni => {
    const schools = await directoryRows('common/schools/' + uni.universityId, school, fetcher);
    if (schools.some(item => item.universityId !== uni.universityId)) throw new Error('官网学院所属学校不匹配');
    return [
      { kind: 'university' as const, sourceId: uni.universityId, name: uni.universityName, universityName: uni.universityName, fileId: uni.logoFileId },
      ...schools.map(item => ({ kind: 'school' as const, sourceId: item.schoolId, name: item.schoolName, universityName: uni.universityName, fileId: item.logoFileId })),
    ];
  });
  const rows = groups.flat();
  const keys = new Set(rows.map(item => item.kind + ':' + item.sourceId));
  if (keys.size !== rows.length) throw new Error('官网组织编号重复');
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = normalizeReactionOrganizationName(row.name);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const organizations = rows.flatMap(row => row.fileId === null ? [] : [
    { ...row, fileId: row.fileId, requiresContext: counts.get(normalizeReactionOrganizationName(row.name))! > 1 },
  ]);
  if (organizations.length > REACTION_BRANDING_ORGANIZATION_LIMIT) throw new Error('官网组织目录超过容量');
  return organizations.sort((a, b) => Number(b.kind === 'university') - Number(a.kind === 'university') || a.sourceId - b.sourceId);
}

export async function readAssociationLogo(fileId: number, fetcher: typeof fetch = fetch) {
  const { bytes, type } = await request('file/image/' + id.parse(fileId), 32 * 1024 ** 2, fetcher);
  if (!type || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(type)) throw new Error('官网 LOGO 图片格式不正确');
  return new File([new Uint8Array(bytes)], fileId + '-logo', { type });
}
