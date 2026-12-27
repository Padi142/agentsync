import type { Audits } from '@agentsync/contract';

/**
 * Whether skills.sh audited the newest version of a folder. Its verdicts are per skill, not per commit,
 * so a version counts as audited only if all three scanners have a verdict and each was made at or after
 * `pushedAt`: the repository's `pushed_at` when the update check first saw this version as the newest.
 * GitHub sets `pushed_at`, so it can't be faked like a commit date. A push to another branch also moves
 * it, which only ever holds a version back.
 */
export function isAudited(audits: Audits, pushedAt: Date | null): boolean {
  if (!pushedAt) return false;
  return [audits.gen, audits.socket, audits.snyk].every((audit) => audit !== null && audit.analyzedAt >= pushedAt);
}

/** An automatic update moves a Pin only to an audited version rated below High. */
export const mayAutoUpdate = (audits: Audits, pushedAt: Date | null) =>
  isAudited(audits, pushedAt) && [audits.gen, audits.socket, audits.snyk].every((audit) => audit?.risk !== 'high' && audit?.risk !== 'critical');
