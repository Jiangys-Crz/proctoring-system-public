/** Admin snapshots can hold entire standings and submission histories. */
export async function readContestAdminSnapshot<T>(url: string, validator: string | null, signal: AbortSignal) {
  const response = await fetch(url, {
    cache: 'no-store', signal, headers: validator ? { 'if-none-match': validator } : undefined,
  });
  if (response.status === 304 && validator) return { changed: false as const, headers: response.headers };
  const body = await response.json().catch(() => null) as { ok: boolean; message?: string; data: T } | null;
  if (!response.ok || !body?.ok) throw new Error(body?.message || '暂时无法读取赛事数据');
  return { changed: true as const, data: body.data, etag: response.headers.get('etag') };
}
