import { languageFamily, resolveJudgeLanguage as resolveSharedJudgeLanguage } from '@cwnupaa/proctor-shared';
import nativeLanguages from './native-judge-languages.json';
export { languageFamily, languageFamilyName, groupJudgeLanguages } from '@cwnupaa/proctor-shared';
export type HydroLanguage = { id: string; name: string };

const aliases = new Map(Object.entries(nativeLanguages).flatMap(([id, profile]) => profile.aliases.map(alias => [alias, id] as const)));
const canonicalLanguage = (id: string) => aliases.get(id.toLowerCase()) || id;

export function resolveJudgeLanguage(requested: string, available: string[], allowed?: string[]) {
  const resolved = resolveSharedJudgeLanguage(requested, available, allowed);
  if (resolved) return resolved;
  const target = canonicalLanguage(requested);
  return available.find(language => (!allowed?.length || allowed.includes(language)) && canonicalLanguage(language) === target) || null;
}

export function examLanguageName(language: HydroLanguage) {
  return language.name || language.id;
}

export function allowedProblemLanguages(problem: { problemType: string; languages: unknown }, restriction: unknown, available: HydroLanguage[]) {
  if (['objective', 'submit_answer'].includes(problem.problemType)) return ['_'];
  const configuredFamilies = Array.isArray(restriction) ? restriction.filter((item): item is string => typeof item === 'string') : [];
  const problemIds = Array.isArray(problem.languages) ? problem.languages.filter((item): item is string => typeof item === 'string').map(canonicalLanguage) : [];
  const candidates = available.filter(language => language.id !== '_' && (!problemIds.length || problemIds.includes(canonicalLanguage(language.id))));
  return candidates
    .filter(language => !configuredFamilies.length || configuredFamilies.includes(languageFamily(language.id) || ''))
    .map(language => language.id);
}
