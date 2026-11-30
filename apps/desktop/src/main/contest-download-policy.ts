export function contestDownloadAllowed(source: string, urls: string[], origin: string, embedded: boolean) {
  if (!embedded || !urls.length) return false;
  try {
    const page = new URL(source);
    if (page.origin !== origin || !(page.pathname === '/contest' || page.pathname.startsWith('/contest/'))) return false;
    return urls.every(value => { const url = new URL(value); return url.protocol === 'blob:' && url.origin === origin; });
  } catch { return false; }
}

export function contestDownloadFilename(value: string, windows = process.platform === 'win32') {
  const filename = value.split(/[/\\]/).pop()?.replace(/[<>:"|?*\u0000-\u001f]/g, '_').slice(0, 200).replace(/[. ]+$/, '');
  if (!filename) return '题目附件';
  const stem = filename.split('.', 1)[0].trimEnd();
  return windows && /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])$/i.test(stem) ? `_${filename}` : filename;
}
