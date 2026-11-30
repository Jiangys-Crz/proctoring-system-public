import { streamStoredZip, type StoredZipEntry } from './stored-zip';
import { isReactionSubmissionId } from './reaction-submission-id';

export type ReactionZipEntry = Omit<StoredZipEntry, 'path'> & { submissionId: string };


export function streamReactionZip(entries: ReactionZipEntry[], signal?: AbortSignal): ReadableStream<Uint8Array> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!isReactionSubmissionId(entry.submissionId) || ids.has(entry.submissionId.toLowerCase())) throw new Error('Invalid or duplicate submission ID');
    if (!Number.isSafeInteger(entry.size) || entry.size <= 0) throw new Error('Invalid MP4 size');
    ids.add(entry.submissionId.toLowerCase());
  }
  return streamStoredZip(entries.map(entry => ({ ...entry, path: `${entry.submissionId}.mp4` })), signal);
}
