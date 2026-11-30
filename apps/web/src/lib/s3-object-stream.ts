import { Readable } from 'node:stream';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { StorageSettings } from './settings';
import { withS3Client } from './s3-client-pool';

/** A GetObject send resolves at headers; hold the pooled client until its body
 * finishes too, so credential/destination churn cannot evict a live download. */
export function openS3ObjectStream(settings: StorageSettings, key: string, signal: AbortSignal): Promise<Readable> {
  return new Promise((resolve, reject) => {
    void withS3Client(settings, async client => {
      signal.throwIfAborted();
      const result = await client.send(new GetObjectCommand({ Bucket: settings.s3.bucket, Key: key }), { abortSignal: signal });
      const body = result.Body;
      if (!(body instanceof Readable)) throw new Error('Invalid body');
      await new Promise<void>(release => {
        let released = false;
        const done = () => {
          if (released) return;
          released = true;
          signal.removeEventListener('abort', abort);
          body.removeListener('end', done);
          body.removeListener('close', done);
          // Keep a harmless error listener until close: the caller may not
          // have attached yet when abort happens just after the headers.
          release();
        };
        const abort = () => body.destroy(new Error('Object download cancelled'));
        body.once('end', done);
        body.once('close', done);
        body.on('error', done);
        body.once('close', () => body.removeListener('error', done));
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) { abort(); reject(new Error('Object download cancelled')); }
        else resolve(body);
        if (body.destroyed || body.readableEnded) done();
      });
    }).catch(() => reject(new Error('Object could not be read')));
  });
}
