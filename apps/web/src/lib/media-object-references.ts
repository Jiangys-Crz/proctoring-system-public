import { Prisma } from '@prisma/client';
import type { StorageSettings } from './settings';
import { isFullRecordingArchivePath, isLiveRecordingObjectPath } from './storage';

const localPrefix = '/api/uploads/file/';
const safeKey = /^(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+$/;

export function canonicalMediaObjectKey(value: string, settings?: StorageSettings): string | null {
  let key = value;
  try {
    const local = value.indexOf(localPrefix);
    if (local === 0 || local > 0 && /^https?:\/\//i.test(value)) {
      key = value.slice(local + localPrefix.length).split(/[?#]/, 1)[0];
    } else if (settings?.s3.publicBaseUrl) {
      const prefix = settings.s3.publicBaseUrl.replace(/\/$/, '') + '/';
      if (value.startsWith(prefix)) key = value.slice(prefix.length).split(/[?#]/, 1)[0];
    }
    key = decodeURIComponent(key);
  } catch { return null; }
  return safeKey.test(key) && !key.split('/').some(part => part === '.' || part === '..') ? key : null;
}

export function mediaObjectAliases(keys: readonly string[], settings?: StorageSettings) {
  const aliases = new Map<string, string>();
  for (const key of keys) {
    const encoded = key.split('/').map(encodeURIComponent).join('/');
    aliases.set(key, key);
    aliases.set(localPrefix + encoded, key);
    if (settings?.s3.publicBaseUrl) {
      const prefix = settings.s3.publicBaseUrl.replace(/\/$/, '');
      aliases.set(`${prefix}/${key}`, key);
      aliases.set(`${prefix}/${encoded}`, key);
    }
  }
  return aliases;
}

/** Check canonical and historical local/S3 paths together. Audit batches avoid
 * issuing a database round trip for every file in a recording directory. */
export async function referencedMediaObjects(db: Prisma.TransactionClient, keys: readonly string[], settings?: StorageSettings) {
  const aliases = mediaObjectAliases(keys, settings);
  const found = new Set<string>();
  if (!aliases.size) return found;
  const forms = Prisma.join([...aliases.keys()]);
  const archiveReferences = keys.some(isFullRecordingArchivePath) ? Prisma.sql`
    UNION SELECT objectPath FROM FullRecordingArchive WHERE objectPath IN (${forms})
  ` : Prisma.empty;
  const otherReferences = keys.every(isLiveRecordingObjectPath) ? Prisma.empty : Prisma.sql`
    UNION SELECT identityPhotoPath FROM LoginRequest WHERE identityPhotoPath IN (${forms})
    UNION SELECT roomVideoPath FROM LoginRequest WHERE roomVideoPath IN (${forms})
    UNION SELECT objectPath FROM VoiceMessage WHERE objectPath IN (${forms})
    UNION SELECT objectPath FROM LiveFrame WHERE objectPath IN (${forms})
    UNION SELECT objectPath FROM ScreenControlImage WHERE objectPath IN (${forms})
  `;
  const qaReferences = keys.some(key => key.startsWith('qa/')) ? Prisma.sql`
    UNION SELECT objectPath FROM QaImageAsset WHERE deletedAt IS NULL AND objectPath IN (${forms})
    UNION SELECT sourceObjectKey FROM ExamFederationAsset WHERE sourceObjectKey IN (${forms})
  ` : Prisma.empty;
  const rows = await db.$queryRaw<{ matchedPath: string }[]>`
    SELECT objectPath AS matchedPath FROM MediaSegment WHERE deletedAt IS NULL AND objectPath IN (${forms})
    UNION SELECT m.objectPath FROM ReactionSegment l JOIN MediaSegment m ON m.id = l.segmentId WHERE m.objectPath IN (${forms})
    UNION SELECT evidencePath FROM Alert WHERE evidenceDeletedAt IS NULL AND evidencePath IN (${forms})
    ${otherReferences} ${qaReferences} ${archiveReferences}
  `;
  for (const row of rows) {
    const key = aliases.get(row.matchedPath) ?? canonicalMediaObjectKey(row.matchedPath, settings);
    if (key) found.add(key);
  }
  const reactionKeys = keys.filter(key => key.startsWith('reactions/') && !found.has(key));
  if (reactionKeys.length) {
    const reactionForms = Prisma.join([...aliases].filter(([, key]) => reactionKeys.includes(key)).map(([form]) => form));
    const reaction = await db.$queryRaw<{ matchedPath: string }[]>`
      SELECT objectPath AS matchedPath FROM ReactionLogo WHERE objectPath IN (${reactionForms})
      UNION SELECT cameraPath FROM Reaction WHERE cameraPath IN (${reactionForms})
      UNION SELECT desktopPath FROM Reaction WHERE desktopPath IN (${reactionForms})
      UNION SELECT metadataPath FROM Reaction WHERE metadataPath IN (${reactionForms})
      UNION SELECT reactionPath FROM Reaction WHERE reactionPath IN (${reactionForms})
    `;
    for (const row of reaction) {
      const key = aliases.get(row.matchedPath);
      if (key) found.add(key);
    }
    const assetKeys = reactionKeys.filter(key => /^reactions\/[^/]+\/assets\//.test(key) && !found.has(key));
    if (assetKeys.length) {
      const exams = [...new Set(assetKeys.map(key => key.split('/')[1]))];
      const configs = await db.reactionConfig.findMany({ where: { examId: { in: exams } }, select: { presentation: true } });
      const json = configs.map(row => JSON.stringify(row.presentation));
      for (const key of assetKeys) {
        const forms = [...aliases].filter(([, target]) => target === key).map(([form]) => JSON.stringify(form));
        if (json.some(value => forms.some(form => value.includes(form)))) found.add(key);
      }
    }
  }
  return found;
}

/** Legacy question images were inserted as signed links in the message body. */
export async function hasLegacyQaImageReference(db: Prisma.TransactionClient, key: string) {
  const rows = await db.$queryRaw<{ used: number }[]>`
    SELECT 1 AS used FROM DUAL WHERE
      EXISTS (SELECT 1 FROM ExamQuestion WHERE LOCATE(${key}, content) > 0 OR LOCATE(${key}, answer) > 0)
      OR EXISTS (SELECT 1 FROM ExamQuestionMessage WHERE LOCATE(${key}, content) > 0)
      OR EXISTS (SELECT 1 FROM ExamAnnouncement WHERE LOCATE(${key}, content) > 0)
  `;
  return rows.length > 0;
}
