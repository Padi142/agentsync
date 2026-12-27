import type { Skill, SkillsOverview, SkillUpdate } from '@agentsync/contract';
import { rpc } from '../rpc';
import type { SkillActions } from '../skill-actions';
import { isAssigned, nicknameOf, riskyVerdicts, shortCommit } from '../skills';

// The one-click fixes for what a Skill asks, shown beside its row and in its detail.

/** Move the Pin to the update that was found. */
export function UpdateButton({ skill, update, actions }: { skill: Skill; update: SkillUpdate; actions: SkillActions }) {
  const { commit } = update.pin;
  const risky = riskyVerdicts(update.audits).length > 0;
  return (
    <button type="button" className={`button small${risky ? ' secondary' : ''}`} disabled={!!actions.busy}
      onClick={() => actions.run(`update:${skill.id}`, () => rpc.skills.update({ skillId: skill.id, commit }), () => `${skill.name} pinned to ${shortCommit(commit)}`)}>
      {actions.busy === `update:${skill.id}` ? 'Updating…' : risky ? 'Update anyway' : 'Update'}
    </button>
  );
}

/** Pin every Machine to the newer version one of them has. */
export function UseEverywhereButton({ skill, commit, actions }: { skill: Skill; commit: string; actions: SkillActions }) {
  return (
    <button type="button" className="button small secondary" disabled={!!actions.busy}
      onClick={() => actions.run(`update:${skill.id}`, () => rpc.skills.update({ skillId: skill.id, commit }),
        () => `${skill.name} pinned to ${shortCommit(commit)} on every Machine`)}>
      Use everywhere
    </button>
  );
}

/** Take the Skill off a Machine where a folder of the person's own is in the way. */
export function NotOnButton({ skill, machineId, machines, actions }: {
  skill: Skill;
  machineId: string;
  machines: SkillsOverview['machines'];
  actions: SkillActions;
}) {
  const nickname = nicknameOf(machineId, machines);
  const rest = machines.map((machine) => machine.id).filter((id) => id !== machineId && isAssigned(skill, id));
  return (
    <button type="button" className="button small secondary" disabled={!!actions.busy}
      onClick={() => actions.run(`assign:${skill.id}`, () => rpc.skills.assign({ skillId: skill.id, assignment: { to: 'chosen', machineIds: rest } }),
        () => `${skill.name} comes off ${nickname} on its next skills sync`)}>
      Not on {nickname}
    </button>
  );
}
