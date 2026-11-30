const preferredLocales = ['zh-CN', 'zh_CN', 'zh', 'cn', 'default', 'en'];
const localeKey = /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/i;
const normalizeLineEndings = (text: string) => text.replace(/\r\n?/g, '\n');

export type ProblemAuthoringContent = {
  text: string;
  language: string | null;
  languages: readonly string[];
  serialize: (nextText: string) => string;
};

/** Decode imported Hydro content for editing while retaining its storage format. */
export function parseProblemAuthoringContent(original: string, preferredLanguage?: string | null): ProblemAuthoringContent {
  function editorValue(content: string, encode: (text: string) => string, language: string | null = null, languages: readonly string[] = []): ProblemAuthoringContent {
    const text = normalizeLineEndings(content);
    return { text, language, languages, serialize: nextText => {
      const next = normalizeLineEndings(nextText);
      return next === text ? original : encode(next);
    } };
  }

  const source = original.trimStart();
  if (source.startsWith('"') || source.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(source);
      if (typeof parsed === 'string') return editorValue(parsed, text => JSON.stringify(text));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const translations = parsed as Record<string, unknown>;
        const languages = Object.keys(translations).filter(key => (preferredLocales.includes(key) || localeKey.test(key))
          && typeof translations[key] === 'string');
        const language = preferredLanguage && languages.includes(preferredLanguage) ? preferredLanguage
          : preferredLocales.find(key => languages.includes(key)) ?? languages[0];
        if (language !== undefined) {
          const content = translations[language] as string;
          return editorValue(content, text => JSON.stringify({ ...translations, [language]: text }), language, languages);
        }
      }
    } catch { /* A plain Markdown statement may start with a brace or quotation mark. */ }
  }
  return editorValue(original, text => text);
}
