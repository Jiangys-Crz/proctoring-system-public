type SourceExam = { platform: string; platformBaseUrl: string; platformContestId: string; hydroBrowserApiKey?: string | null };
export const supportsReaction = (platform: string) => ['NOVAJUDGE', 'HYDRO', 'HYDRO_BROWSER'].includes(platform);

export function reactionSource(exam: Pick<SourceExam, 'platform' | 'platformContestId'>) {
  if (exam.platform === 'NOVAJUDGE') return 'NOVAJUDGE_CCS';
  if (exam.platform === 'HYDRO_BROWSER') return 'HYDRO_CONTEST';
  // HYDRO is the historical database value for exams judged on this platform.
  if (exam.platform === 'HYDRO') return 'LOCAL_HYDRO';
  throw new Error('REACTION_PLATFORM_UNSUPPORTED');
}

/** Domain paths are part of a Hydro contest's identity. Never mix their records. */
export function sameReactionSource(left: SourceExam, right: SourceExam) {
  const base = (exam: SourceExam) => {
    if (reactionSource(exam) === 'LOCAL_HYDRO') return exam.platformBaseUrl.replace(/\/+$/, '');
    const url = new URL(exam.platformBaseUrl);
    return url.origin + (exam.platform === 'NOVAJUDGE' ? '' : url.pathname.replace(/\/+$/, ''));
  };
  return left.platform === right.platform && left.platformContestId === right.platformContestId && base(left) === base(right);
}
