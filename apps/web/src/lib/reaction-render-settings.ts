import type { ReactionLogoMatchBy } from '@prisma/client';
import { normalizeReactionOrganizationName, type ReactionBrandingSettings, type ReactionBrandingLogoSelection } from './reaction-branding-contract';

export function reactionLogoOrganizationName(matchBy: ReactionLogoMatchBy, candidate: { school: string | null; college: string | null }) {
  return matchBy === 'COLLEGE' ? candidate.college : candidate.school;
}

export type OrganizationContext = { matchBy: ReactionLogoMatchBy; school: string | null };
/** One system-wide exact organization map; legacy exam/team overrides are not inputs. */
export function reactionLogoSelection(branding: ReactionBrandingSettings, organizationName: string | null, context?: OrganizationContext): ReactionBrandingLogoSelection {
  const normalizedOrganizationName = organizationName ? normalizeReactionOrganizationName(organizationName) || null : null;
  const school = context?.school && normalizeReactionOrganizationName(context.school);
  const matches = normalizedOrganizationName ? branding.organizations.filter(item => {
    if (normalizeReactionOrganizationName(item.name) !== normalizedOrganizationName) return false;
    if (!context || !item.kind) return !item.requiresContext;
    if (context.matchBy === 'SCHOOL') return item.kind === 'university';
    if (item.kind !== 'school') return false;
    return school ? normalizeReactionOrganizationName(item.universityName || '') === school : !item.requiresContext;
  }) : [];
  const organization = matches.length === 1 ? matches[0] : undefined;
  if (organization) return { logoId: organization.logoId, basis: 'system-organization', organizationName: normalizedOrganizationName, normalizedOrganizationName };
  if (branding.defaultLogoId) return { logoId: branding.defaultLogoId, basis: 'system-default', organizationName: null, normalizedOrganizationName };
  return { logoId: null, basis: 'built-in-default', organizationName: null, normalizedOrganizationName };
}
