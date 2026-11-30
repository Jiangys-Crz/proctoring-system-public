export function coalesceContestRead<T>(pending: Map<string, Promise<T>>, key: string, load: () => Promise<T>) {
  const existing = pending.get(key);
  if (existing) return existing;
  const reading = load().finally(() => {
    if (pending.get(key) === reading) pending.delete(key);
  });
  pending.set(key, reading);
  return reading;
}
