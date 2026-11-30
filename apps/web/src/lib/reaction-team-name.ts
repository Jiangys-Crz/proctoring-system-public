type ReactionTeamNameInput = {
  examId: string;
  teamId: string;
  contestType?: 'INDIVIDUAL' | 'TEAM' | null;
  candidate?: { examId: string; examNumber: string; name?: string | null; teamName: string | null } | null;
  teamEvent?: { examId: string; type: string; remoteId: string; payload: unknown } | null;
};

export type ReactionTeamIdentity = {
  teamName: string;
  source: 'CANDIDATE_NAME' | 'CANDIDATE_TEAM_NAME' | 'CCS_TEAM_NAME' | 'TEAM_ID';
};

/**
 * Resolve the Reaction display name strictly from the matching exam/account:
 * - INDIVIDUAL contests display the candidate's personal name (falling back to CCS name, then account).
 * - TEAM contests display the configured team name (falling back to CCS team name, then account; never a personal name).
 * Old Reaction snapshots are never trusted as fallbacks.
 */
export function resolveReactionTeamIdentity({
  examId,
  teamId,
  contestType,
  candidate,
  teamEvent,
}: ReactionTeamNameInput): ReactionTeamIdentity {
  if (candidate?.examId === examId && candidate.examNumber === teamId) {
    if (contestType === 'INDIVIDUAL') {
      const candidateName = candidate.name?.trim();
      if (candidateName) return { teamName: candidateName, source: 'CANDIDATE_NAME' };
    } else {
      const configuredName = candidate.teamName?.trim();
      if (configuredName) return { teamName: configuredName, source: 'CANDIDATE_TEAM_NAME' };
    }
  }
  if (teamEvent?.examId === examId && teamEvent.type === 'teams' && teamEvent.remoteId === teamId) {
    const payload = teamEvent.payload;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const team = payload as Record<string, unknown>;
      const id = typeof team.id === 'string' || typeof team.id === 'number' ? String(team.id) : '';
      if (id === teamId && !team.__reactionDeleted && typeof team.name === 'string' && team.name.trim()) {
        return { teamName: team.name.trim(), source: 'CCS_TEAM_NAME' };
      }
    }
  }
  return { teamName: teamId, source: 'TEAM_ID' };
}

export function resolveReactionTeamName(input: ReactionTeamNameInput): string {
  return resolveReactionTeamIdentity(input).teamName;
}
