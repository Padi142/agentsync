import type { Skill, SkillsOverview } from '@agentsync/contract';
import { rpc } from '../rpc';
import type { SkillActions } from '../skill-actions';
import { askText, describeState, isAssigned, machineNames, nicknameOf, shortCommit, type Entry } from '../skills';
import { Icon } from './Icon';
import { SkillDetail } from './SkillDetail';
import { NotOnButton, UpdateButton, UseEverywhereButton } from './SkillFixes';

/** "k of n machines" that have it installed; hovering names each Machine's state. */
function MachineCount({ skill, overview }: { skill: Skill; overview: SkillsOverview }) {
  const set = skill.machines.filter((state) => isAssigned(skill, state.machineId));
  const installed = set.filter((state) => state.status === 'installed').length;
  const states = skill.machines.map((state) => `${nicknameOf(state.machineId, overview.machines)}: ${describeState(skill, state).label}`);
  return <span className="sk-dots" title={states.join('\n')}>{installed} of {set.length} {set.length === 1 ? 'machine' : 'machines'}</span>;
}

/**
 * A row of the list. A Skill opens to its detail; its most pressing ask is the reason on the right and,
 * where one click fixes it, the action beside the row. A Found Skill is a static row with Ignore and
 * Sync; `onSelect` adds its checkbox when the row can be picked with others.
 */
export function EntryRow({ entry, overview, actions, open, onToggle, onIgnore, selected, onSelect }: {
  entry: Entry;
  overview: SkillsOverview;
  actions: SkillActions;
  onIgnore?: () => void;
  selected?: boolean;
  onSelect?: () => void;
  open: boolean;
  onToggle: () => void;
}) {
  const { busy, run } = actions;

  if (entry.type === 'found') {
    const { found } = entry;
    const source = found.machines[0]; // Sync pins the first Machine's copy, so show its commit.
    return (
      <li>
        <div className="sk-line" data-selectable={onSelect ? true : undefined}>
          {onSelect ? <label className="sk-row-selection"><input type="checkbox" className="sk-checkbox" aria-label={`Select ${found.name}`} checked={selected} onChange={onSelect} disabled={!!busy} /></label> : null}
          <div className="sk-row-static">
            <span className="row-title"><strong>{found.name}</strong><span className="sk-src">{source.ref ? shortCommit(source.ref) : ''}</span></span>
            <span className="sk-dots">{machineNames(found.machines.map((machine) => machine.machineId), overview.machines)}</span>
          </div>
          <div className="sk-line-action">
            <button type="button" className="sk-text-button" disabled={!!busy} onClick={onIgnore} title="Hide from this list">Ignore</button>
            <button type="button" className="button small secondary" disabled={!!busy} aria-label={`Sync ${found.name}`}
              onClick={() => run(`add:${found.name}`, () => rpc.skills.add({ repo: found.source, name: found.name, machineId: source.machineId }),
                (added) => `${added.name} now syncing at ${shortCommit(added.pin.commit)}, the version ${nicknameOf(source.machineId, overview.machines)} has`)}>
              {busy === `add:${found.name}` ? 'Syncing…' : 'Sync'}
            </button>
          </div>
        </div>
      </li>
    );
  }

  const { skill } = entry;
  const [first, ...more] = entry.asks;

  const action = first?.kind === 'update' && skill.update ? <UpdateButton skill={skill} update={skill.update} actions={actions} />
    : first?.kind === 'newer' ? <UseEverywhereButton skill={skill} commit={first.commit} actions={actions} />
    : first?.kind === 'blocked' ? <NotOnButton skill={skill} machineId={first.machineId} machines={overview.machines} actions={actions} />
    : null;

  const reason = first ? (
    <span className="sk-reason" data-tone={first.kind === 'update' ? (first.risky.length ? 'warn' : 'update') : first.kind === 'failed' ? 'error' : first.kind === 'newer' ? undefined : 'warn'}>
      {askText(first, overview.machines)}
      {more.length ? <span className="muted">+{more.length}</span> : null}
    </span>
  ) : <span className="sk-reason" aria-label="Nothing to do"><Icon name="check" /></span>;

  return (
    <li data-open={open || undefined}>
      <div className="sk-line">
        <button type="button" className="row-link sk-row" onClick={onToggle} aria-expanded={open}>
          <span className="row-title"><strong>{skill.name}</strong><span className="sk-src">{shortCommit(skill.pin.commit)}</span></span>
          <MachineCount skill={skill} overview={overview} />
          {reason}
          <span className="row-chevron"><Icon name="chevron" /></span>
        </button>
        <div className="sk-line-action">{action}</div>
      </div>
      {open ? <SkillDetail skill={skill} overview={overview} actions={actions} /> : null}
    </li>
  );
}
