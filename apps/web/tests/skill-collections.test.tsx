// @vitest-environment jsdom
import type { Skill, SkillRequest, SkillsOverview } from '@agentsync/contract';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddSkillDialog } from '../src/components/AddSkillDialog';
import { CollectionDialog } from '../src/components/CollectionDialog';
import { RequestDialog } from '../src/components/RequestDialog';
import { SkillCollections } from '../src/components/SkillCollections';
import { addSkills, useSkillActions } from '../src/skill-actions';

const { api, invalidate, close } = vi.hoisted(() => ({
  api: {
    addMany: vi.fn(), setIgnored: vi.fn(), collection: vi.fn(), audits: vi.fn(),
    search: vi.fn(), inspect: vi.fn(), getRequest: vi.fn(), approveRequest: vi.fn(),
  },
  invalidate: vi.fn(), close: vi.fn(),
}));
vi.mock('../src/rpc', () => ({ rpc: { skills: api } }));
vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ invalidate }) }));
vi.mock('../src/components/SkillDetail', () => ({ SkillDetail: () => <div>Skill details</div>, Verdicts: () => null }));

const synced: Skill = {
  id: 's1', name: 'tdd', repo: { id: 1, fullName: 'matt/skills' }, path: 'tdd', assignment: { to: 'all' }, autoUpdate: true, update: null, createdAt: new Date(0),
  pin: { commit: 'a'.repeat(40), treeSha: 'a'.repeat(40), installedHash: 'a'.repeat(40), committedAt: new Date(0) },
  machines: [{ machineId: 'laptop', status: 'installed' }],
};
const overview: SkillsOverview = {
  settings: { autoUpdate: false }, skills: [], requests: [],
  found: [
    { kind: 'github', name: 'animate', source: 'emilkowalski/skill', machines: [{ machineId: 'laptop', ref: null }] },
    { kind: 'github', name: 'apple-design', source: 'emilkowalski/skill', machines: [{ machineId: 'laptop', ref: null }] },
    { kind: 'github', name: 'find-skills', source: 'vercel-labs/skills', machines: [{ machineId: 'laptop', ref: null }] },
  ],
  ignored: [{ repo: 'emilkowalski/skill', name: 'break-ui' }],
  machines: [{ id: 'laptop', nickname: 'Laptop', checkedInAt: null }],
};

const audit = { risk: 'safe' as const, analyzedAt: new Date(0) };

function Library({ data = overview, query = '' }: { data?: SkillsOverview; query?: string }) {
  const actions = useSkillActions();
  return <><SkillCollections overview={data} actions={actions} query={query} onClearQuery={() => undefined} onBrowse={() => undefined} onReview={() => undefined} /><p role="status">{actions.status?.text}</p></>;
}
function Picker() {
  const actions = useSkillActions();
  return <CollectionDialog repo="emilkowalski/skill" onClose={close} overview={overview} actions={actions} />;
}

beforeEach(() => {
  vi.clearAllMocks();
  invalidate.mockResolvedValue(undefined);
  api.setIgnored.mockResolvedValue(undefined);
  api.addMany.mockImplementation(async ({ skills }: { skills: { name: string }[] }) => ({ added: skills.map(({ name }) => name), failed: [], rest: [] }));
  // Every name a test asks about is on offer, unless it says otherwise.
  api.collection.mockImplementation(async ({ repo }: { repo: string }) => ({ repo, commit: 'a'.repeat(40), names: overview.found.flatMap(({ name }) => name), next: null }));
  api.audits.mockImplementation(async ({ names }: { names: string[] }) => names.map((name) => ({ name, audits: { gen: audit, socket: audit, snyk: audit } })));
  // Some browsers throw when the dialog is already open.
  HTMLDialogElement.prototype.showModal = function () { if (this.open) throw new DOMException('Already open', 'InvalidStateError'); this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
afterEach(cleanup);

describe('Adding skills in bulk', () => {
  const inputs = (count: number) => Array.from({ length: count }, (_, i) => ({ repo: 'a/b', name: `skill-${i}` }));

  it('sends what a call didn’t get to again, and counts failures as it goes', async () => {
    api.addMany.mockResolvedValueOnce({ added: ['skill-0'], failed: [{ name: 'skill-1', code: 'NOT_FOUND' }], rest: ['skill-2'] });
    const progress: unknown[] = [];
    const result = await addSkills(inputs(3), (step) => progress.push(step));
    expect(api.addMany.mock.calls.map(([input]) => input.skills.map(({ name }: { name: string }) => name))).toEqual([['skill-0', 'skill-1', 'skill-2'], ['skill-2']]);
    expect(result.added).toBe(2);
    expect(result.failed).toEqual([{ name: 'skill-1', error: 'GitHub has no such skill, or it’s gone.' }]);
    expect(progress.at(-1)).toEqual({ done: 3, failed: 1 });
  });

  it('stops when GitHub is down, reporting everything not tried as failed', async () => {
    // Each call fails on its first skill and hands back the others.
    api.addMany.mockImplementation(async ({ skills: [first, ...rest] }: { skills: { name: string }[] }) =>
      ({ added: [], failed: [{ name: first!.name, code: 'UPSTREAM_UNAVAILABLE' }], rest: rest.map(({ name }) => name) }));
    const total = 6 * 6;
    const { added, failed } = await addSkills(inputs(total));
    // The four calls running at once may finish, but the rest of the queue never starts.
    expect(api.addMany.mock.calls.length).toBeLessThanOrEqual(4);
    expect(added).toBe(0);
    expect(failed.map(({ name }) => name).sort()).toEqual(inputs(total).map(({ name }) => name).sort());
    expect(new Set(failed.map(({ error }) => error))).toEqual(new Set(['GitHub or skills.sh didn’t answer. Try again in a minute.']));
  });
});

describe('the Skills lists', () => {
  it('restores an entire repository larger than one API batch', async () => {
    const ignored = Array.from({ length: 501 }, (_, i) => ({ repo: 'large/collection', name: `skill-${i}` }));
    render(<Library data={{ ...overview, found: [], ignored }} />);
    fireEvent.click(screen.getByRole('button', { name: '501 ignored' }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore all' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('501 skills restored'));
    expect(api.setIgnored.mock.calls.map(([input]) => input.names.length)).toEqual([500, 1]);
    expect(api.setIgnored.mock.calls.flatMap(([input]) => input.names)).toEqual(expect.arrayContaining(ignored.map(({ name }) => name)));
  });

  it('keeps found skills out of Needs you, and tucks them away once something is synced', () => {
    const { rerender } = render(<Library />);
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
    expect(screen.getByRole('button', { name: /^emilkowalski\/skill,/ })).toBeTruthy();
    rerender(<Library data={{ ...overview, skills: [synced] }} />);
    expect(screen.queryByRole('button', { name: /^emilkowalski\/skill,/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByRole('button', { name: /^emilkowalski\/skill,/ })).toBeTruthy();
  });

  it('search reveals only matching skills, and the repository action covers only those', () => {
    render(<Library query="apple" />);
    expect(screen.getByRole('button', { name: 'Sync apple-design' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sync animate' })).toBeNull();
    expect(screen.queryByRole('button', { name: /vercel-labs/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sync 1 skill from emilkowalski/skill' })).toBeTruthy();
  });

  it('offers Update all only when nothing is filtered out, since it updates every Skill', () => {
    const update = { pin: { ...synced.pin, commit: 'b'.repeat(40) }, audits: { gen: audit, socket: audit, snyk: audit }, audited: true };
    const data = { ...overview, skills: ['tdd', 'tdd-two'].map((name): Skill => ({ ...synced, id: name, name, update })) };
    const { rerender } = render(<Library data={data} />);
    expect(screen.getByRole('button', { name: 'Update all' })).toBeTruthy();
    rerender(<Library data={data} query="tdd-two" />);
    expect(screen.queryByRole('button', { name: 'Update all' })).toBeNull();
  });

  it('confirms a bulk sync, naming flagged skills, keeps Machine versions and says why a skill failed', async () => {
    api.audits.mockResolvedValueOnce([
      { name: 'animate', audits: { gen: audit, socket: audit, snyk: { risk: 'high', analyzedAt: new Date(0) } } },
      { name: 'apple-design', audits: { gen: audit, socket: audit, snyk: audit } },
    ]);
    api.addMany.mockResolvedValueOnce({ added: ['animate'], failed: [{ name: 'apple-design', code: 'NO_MATCHING_COMMIT' }], rest: [] });
    render(<Library />);
    fireEvent.click(screen.getByRole('button', { name: 'Sync 2 skills from emilkowalski/skill' }));
    expect(api.addMany).not.toHaveBeenCalled();
    const flagged = await screen.findByRole('list', { name: 'Skills with High or Critical audits', hidden: true });
    expect(flagged.textContent).toContain('animate');
    expect(flagged.textContent).not.toContain('apple-design');
    fireEvent.click(screen.getByRole('button', { name: 'Sync anyway', hidden: true }));
    await screen.findByText(/1 synced\. apple-design: That Machine’s copy matches no version/);
    expect(api.addMany).toHaveBeenCalledExactlyOnceWith({ repo: 'emilkowalski/skill', skills: [
      { name: 'animate', machineId: 'laptop' }, { name: 'apple-design', machineId: 'laptop' },
    ] });
  });

  it('leaves out skills the repository no longer has, and says so before anything starts', async () => {
    api.collection.mockResolvedValueOnce({ repo: 'emilkowalski/skill', commit: 'a'.repeat(40), names: ['animate'], next: null });
    render(<Library />);
    fireEvent.click(screen.getByRole('button', { name: 'Sync 2 skills from emilkowalski/skill' }));
    await screen.findByText('No longer installable from this repo: apple-design.');
    fireEvent.click(screen.getByRole('button', { name: 'Sync 1 skill', hidden: true }));
    await waitFor(() => expect(api.addMany).toHaveBeenCalledExactlyOnceWith({ repo: 'emilkowalski/skill', skills: [{ name: 'animate', machineId: 'laptop' }] }));
  });

  it('still allows a bulk sync when audits can’t be checked, and says so', async () => {
    api.audits.mockRejectedValueOnce(new Error('down'));
    render(<Library />);
    fireEvent.click(screen.getByRole('button', { name: 'Sync 2 skills from emilkowalski/skill' }));
    await screen.findByText('Couldn’t check security audits right now.');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sync 2 skills', hidden: true }).disabled).toBe(false);
  });

  it('syncs a lone skill without asking', async () => {
    render(<Library />);
    fireEvent.click(screen.getByRole('button', { name: 'Sync 1 skill from vercel-labs/skills' }));
    await waitFor(() => expect(api.addMany).toHaveBeenCalledExactlyOnceWith({ repo: 'vercel-labs/skills', skills: [{ name: 'find-skills', machineId: 'laptop' }] }));
    expect(api.audits).not.toHaveBeenCalled();
  });

  it('restores ignored skills', async () => {
    render(<Library />);
    fireEvent.click(screen.getByRole('button', { name: '1 ignored' }));
    fireEvent.click(screen.getByRole('button', { name: /emilkowalski\/skill, 1 skill/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(api.setIgnored).toHaveBeenCalledWith({ repo: 'emilkowalski/skill', names: ['break-ui'], ignored: false }));
  });

  it('browses every repository page with nothing ticked, and leaving a skill unticked ignores nothing', async () => {
    api.collection.mockResolvedValueOnce({ repo: 'emilkowalski/skill', commit: 'a'.repeat(40), names: ['animate', 'apple-design'], next: 20 })
      .mockResolvedValueOnce({ repo: 'emilkowalski/skill', commit: 'a'.repeat(40), names: ['break-ui', 'new-upstream'], next: null });
    render(<Picker />);
    const animate = await screen.findByRole<HTMLInputElement>('checkbox', { name: /animate/, hidden: true });
    expect(screen.getAllByRole<HTMLInputElement>('checkbox', { hidden: true }).every((box) => !box.checked)).toBe(true);
    fireEvent.click(animate);
    fireEvent.click(screen.getByRole('button', { name: 'Sync 1 skill', hidden: true }));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(api.collection).toHaveBeenLastCalledWith({ repo: 'emilkowalski/skill', offset: 20, commit: 'a'.repeat(40) });
    expect(api.setIgnored).not.toHaveBeenCalled();
    expect(api.addMany).toHaveBeenCalledExactlyOnceWith({ repo: 'emilkowalski/skill', skills: [{ name: 'animate', machineId: 'laptop' }] });
  });
});

describe('the Skills dialogs', () => {
  it('reads a repository again after it failed, with the dialog still open', async () => {
    api.collection.mockRejectedValueOnce(new Error('offline'));
    render(<Picker />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again', hidden: true }));
    expect(await screen.findByRole('checkbox', { name: /animate/, hidden: true })).toBeTruthy();
  });

  it('moves from one Skill Request to another, and says in the dialog why approving failed', async () => {
    const request = (id: string): SkillRequest => ({
      id, status: 'open', repo: { id: 1, fullName: `o/${id}` }, machine: { id: 'laptop', nickname: 'Laptop' }, moved: false, createdAt: new Date(0),
      skills: [{ name: 'tdd', path: 'tdd', pin: synced.pin, audits: { gen: audit, socket: audit, snyk: audit }, conflict: null }],
    } as unknown as SkillRequest);
    api.getRequest.mockImplementation(async ({ requestId }: { requestId: string }) => request(requestId));
    function Review({ id }: { id: string }) {
      return <RequestDialog requestId={id} overview={overview} actions={useSkillActions()} onClose={close} />;
    }
    const { rerender } = render(<Review id="one" />);
    await screen.findByText('o/one');
    rerender(<Review id="two" />);
    await screen.findByText('o/two');

    api.approveRequest.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve 1 skill', hidden: true }));
    expect((await screen.findByRole('alert', { hidden: true })).textContent).toMatch(/Check your connection/);
    expect(close).not.toHaveBeenCalled();
  });

  it('opens Add skills on an empty search each time, even after closing it from a preview', async () => {
    api.search.mockResolvedValue([{ name: 'tdd', source: 'matt/skills', installs: 1 }]);
    api.inspect.mockReturnValue(new Promise(() => {}));
    function Add({ open }: { open: boolean }) {
      return <AddSkillDialog open={open} onClose={close} taken={new Set()} actions={useSkillActions()} onCollection={() => undefined} />;
    }
    const { rerender } = render(<Add open />);
    fireEvent.change(screen.getByRole('searchbox', { hidden: true }), { target: { value: 'tdd' } });
    fireEvent.click(await screen.findByRole('button', { name: /matt\/skills/, hidden: true }));
    expect(screen.queryByRole('searchbox', { hidden: true })).toBeNull();
    rerender(<Add open={false} />);
    rerender(<Add open />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { hidden: true });
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('');
  });
});
