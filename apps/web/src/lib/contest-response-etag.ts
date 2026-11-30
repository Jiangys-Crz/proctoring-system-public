export function contestEtagMatches(request: Request, etag: string) {
  const current = etag.replace(/^W\//, '');
  return request.headers.get('if-none-match')?.split(',').some(value => {
    const validator = value.trim();
    return validator === '*' || validator.replace(/^W\//, '') === current;
  }) ?? false;
}
