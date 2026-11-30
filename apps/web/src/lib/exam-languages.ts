import { nativeExamLanguageFamily, nativeSubmissionLanguageId } from '@cwnupaa/proctor-shared';
import nativeLanguages from './native-judge-languages.json';
export { languageFamily, languageFamilyName, groupJudgeLanguages } from '@cwnupaa/proctor-shared';
export type JudgeLanguage = { id: string; name: string };

const acceptedLanguages = new Map(Object.entries(nativeLanguages).flatMap(([id, profile]) =>
  [id, ...profile.aliases].map(alias => [alias.toLowerCase(), id] as const)));

export function resolveJudgeLanguage(requested: string, allowed: string[]) {
  const id = requested === '_' ? requested : acceptedLanguages.get(requested.trim().toLowerCase());
  return id && allowed.includes(id) ? id : null;
}

export function examLanguageName(language: JudgeLanguage) {
  return language.name || language.id;
}

export function allowedProblemLanguages(problem: { problemType: string; languages: unknown }, restriction: unknown, available: JudgeLanguage[]) {
  if (['objective', 'submit_answer'].includes(problem.problemType)) return ['_'];
  const examChoices = Array.isArray(restriction) ? restriction.filter((item): item is string => typeof item === 'string') : [];
  const problemChoices = Array.isArray(problem.languages) ? problem.languages.filter((item): item is string => typeof item === 'string') : [];
  const examFamilies = new Set(examChoices.map(nativeExamLanguageFamily));
  const problemIds = new Set(problemChoices.map(nativeSubmissionLanguageId));
  return available.filter(({ id }) => {
    const family = nativeExamLanguageFamily(id);
    return family && nativeSubmissionLanguageId(id) === id
      && (!problemChoices.length || problemIds.has(id))
      && (!examChoices.length || examFamilies.has(family));
  }).map(language => language.id);
}
