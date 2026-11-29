import { createHash } from 'node:crypto';

function canonical(value: unknown): string {
  const chunks: string[] = []; let nodes = 0, length = 0;
  const append = (part: string) => { length += part.length; if (length > 32 * 1024 * 1024) throw new RangeError('JSON value exceeds the supported size'); chunks.push(part); };
  const walk = (item: unknown, depth: number) => {
    if (++nodes > 500000 || depth > 64) throw new RangeError('JSON value exceeds the supported complexity');
    if (item === undefined) { append('null'); return; }
    if (item === null || typeof item !== 'object') { append(JSON.stringify(item)); return; }
    if (item instanceof Date) { append(JSON.stringify(item.toISOString())); return; }
    if (Array.isArray(item)) { append('['); for (let index = 0; index < item.length; index++) { if (index) append(','); walk(item[index], depth + 1); } append(']'); return; }
    append('{');
    const pairs = Object.entries(item).filter(([, child]) => child !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    pairs.forEach(([key, child], index) => { if (index) append(','); append(JSON.stringify(key) + ':'); walk(child, depth + 1); }); append('}');
  };
  walk(value, 0); return chunks.join('');
}
export const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
