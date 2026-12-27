// @vitest-environment jsdom
import { ORPCError } from '@orpc/client';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openRoute } from './route-mocks';

// The real router, routes and useBlocker; only the API is faked.
const { rpc } = vi.hoisted(() => {
  const machine = { id: 'b', nickname: 'server-b', hostname: 'server-b', os: 'linux', targets: [], createdAt: new Date(0), lastSeenAt: null };
  const conflict = (id: string, text: string) => ({
    id, text, baseRevision: 1, serverRevision: 1, status: 'open', url: `http://x/conflicts/${id}`,
    createdAt: new Date(0), closedAt: null,
  });
  return {
    rpc: {
      session: vi.fn(async () => ({ id: 'u', name: 'U', email: 'u@example.com' })),
      template: {
        get: vi.fn(async () => ({ revision: 1, text: 'base', updatedAt: null })),
        put: vi.fn(),
        history: vi.fn(async () => []),
        revision: vi.fn(async ({ revision }: { revision: number }) =>
          ({ revision, text: `text ${revision}`, createdAt: new Date(0) })),
        rollback: vi.fn(),
      },
      machines: { list: vi.fn(async () => [machine]), get: vi.fn(async () => machine) },
      skills: { overview: vi.fn(async () => ({ settings: { autoUpdate: false }, skills: [], found: [], machines: [] })) },
      variables: {
        get: vi.fn(async () => ({ machineId: 'b', variables: { editor: 'vim' }, revision: 1 })),
        history: vi.fn(async () => []),
      },
      conflicts: {
        list: vi.fn(async () => []),
        get: vi.fn(async ({ conflictId }: { conflictId: string }) =>
          conflict(conflictId, conflictId === 'c1' ? 'merged one' : 'merged two')),
        create: vi.fn(),
        resolve: vi.fn(),
      },
    },
  };
});
vi.mock('../src/rpc', () => ({ rpc }));
// The tracker sends from a timer that can outlive the page.
vi.mock('../src/analytics', () => ({ Analytics: () => null, useIdentify: () => {} }));

const { routeTree } = await import('../src/routeTree.gen');

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const open = (path: string) => openRoute(routeTree, path);

let confirm: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  confirm = vi.spyOn(window, 'confirm').mockReturnValue(true); // "Leave without saving?" → yes
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('an operation that finishes after its page was left', () => {
  it("doesn't take the user away from another page's unsaved edits (Template save → CONFLICT)", async () => {
    const router = await open('/');
    fireEvent.change(await screen.findByLabelText('Template'), { target: { value: 'mine' } });
    const put = deferred<never>();
    rpc.template.put.mockReturnValue(put.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await act(() => router.navigate({ to: '/machines/$machineId', params: { machineId: 'b' } }));
    const value = await screen.findByLabelText<HTMLTextAreaElement>('Value of editor');
    fireEvent.change(value, { target: { value: 'emacs' } });
    const prompts = confirm.mock.calls.length;

    rpc.conflicts.create.mockResolvedValue({ id: 'c9' });
    await act(async () => put.reject(new ORPCError('CONFLICT', { defined: true, data: { currentRevision: 2 } })));

    expect(rpc.conflicts.create).toHaveBeenCalledWith({ baseRevision: 1, text: 'mine' }); // The edit is kept.
    expect(router.state.location.pathname).toBe('/machines/b');
    expect(screen.getByLabelText<HTMLTextAreaElement>('Value of editor').value).toBe('emacs');
    expect(confirm.mock.calls.length).toBe(prompts);
  });

  it("doesn't take the user away from another Conflict's merge (resolve succeeds late)", async () => {
    const router = await open('/conflicts/c1');
    const resolve = deferred<unknown>();
    rpc.conflicts.resolve.mockReturnValue(resolve.promise);
    fireEvent.click(await screen.findByRole('button', { name: 'Save and resolve' }));

    await act(() => router.navigate({ to: '/conflicts/$conflictId', params: { conflictId: 'c2' } }));
    await vi.waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>('Merged Template').value).toBe('merged two'));
    const merge = screen.getByLabelText<HTMLTextAreaElement>('Merged Template');
    fireEvent.change(merge, { target: { value: 'merged two, edited' } });

    await act(async () => resolve.resolve({ conflict: {}, template: { revision: 5, text: 'merged one', updatedAt: null } }));

    expect(router.state.location.pathname).toBe('/conflicts/c2');
    expect(screen.getByLabelText<HTMLTextAreaElement>('Merged Template').value).toBe('merged two, edited');
  });

  it('still opens the new Conflict when the user stayed on the page', async () => {
    const router = await open('/');
    fireEvent.change(await screen.findByLabelText('Template'), { target: { value: 'mine' } });
    rpc.template.put.mockRejectedValue(new ORPCError('CONFLICT', { defined: true, data: { currentRevision: 2 } }));
    rpc.conflicts.create.mockResolvedValue({ id: 'c1' });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save' })));
    await act(() => router.load());

    expect(router.state.location.pathname).toBe('/conflicts/c1');
    expect(confirm).not.toHaveBeenCalled(); // The edit lives in the Conflict, so leaving needs no prompt.
  });
});

describe('a rollback that finishes after another revision was selected', () => {
  it('keeps the newer selection instead of jumping to the rolled-back revision', async () => {
    rpc.template.get.mockResolvedValue({ revision: 3, text: 'text 3', updatedAt: null });
    rpc.template.history.mockResolvedValue([3, 2, 1].map((revision) => ({ revision, createdAt: new Date(0) })));
    const router = await open('/history?revision=1');
    const rollback = deferred<unknown>();
    rpc.template.rollback.mockReturnValue(rollback.promise);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to this revision' }));

    await act(() => router.navigate({ to: '/history', search: { revision: 2 } }));
    await act(async () => rollback.resolve({ revision: 4, text: 'text 1', updatedAt: null }));

    expect(router.state.location.search).toEqual({ revision: 2 });
    expect(screen.getByText('Restored revision 1 as revision 4.')).toBeTruthy();
  });

  it('keeps a selection whose page is still loading when the rollback finishes', async () => {
    rpc.template.get.mockResolvedValue({ revision: 3, text: 'text 3', updatedAt: null });
    rpc.template.history.mockResolvedValue([3, 2, 1].map((revision) => ({ revision, createdAt: new Date(0) })));
    const router = await open('/history?revision=1');
    const rollback = deferred<unknown>();
    rpc.template.rollback.mockReturnValue(rollback.promise);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to this revision' }));

    // Select revision 2, whose loader is still waiting for the server when the rollback lands.
    const revision2 = deferred<unknown>();
    const load = rpc.template.revision.getMockImplementation()!;
    rpc.template.revision.mockImplementation(({ revision }: { revision: number }) =>
      revision === 2 ? revision2.promise : load({ revision }));
    let selecting!: Promise<void>;
    act(() => { selecting = router.navigate({ to: '/history', search: { revision: 2 } }); });
    await act(async () => rollback.resolve({ revision: 4, text: 'text 1', updatedAt: null }));
    await act(async () => {
      revision2.resolve({ revision: 2, text: 'text 2', createdAt: new Date(0) });
      await selecting;
    });
    rpc.template.revision.mockImplementation(load);

    expect(router.state.location.search).toEqual({ revision: 2 });
  });

  it('opens the new revision when the user stayed on the rolled-back one', async () => {
    rpc.template.get.mockResolvedValue({ revision: 3, text: 'text 3', updatedAt: null });
    rpc.template.history.mockResolvedValue([3, 2, 1].map((revision) => ({ revision, createdAt: new Date(0) })));
    const router = await open('/history?revision=1');
    rpc.template.rollback.mockResolvedValue({ revision: 4, text: 'text 1', updatedAt: null });
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Roll back to this revision' })));
    await act(() => router.load());

    expect(router.state.location.search).toEqual({ revision: 4 });
  });

  it('sends one rollback for a double click', async () => {
    rpc.template.get.mockResolvedValue({ revision: 3, text: 'text 3', updatedAt: null });
    rpc.template.history.mockResolvedValue([3, 2, 1].map((revision) => ({ revision, createdAt: new Date(0) })));
    await open('/history?revision=1');
    const rollback = deferred<unknown>();
    rpc.template.rollback.mockClear().mockReturnValue(rollback.promise);
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Roll back to this revision' });
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    await act(async () => rollback.resolve({ revision: 4, text: 'text 1', updatedAt: null }));
    expect(rpc.template.rollback).toHaveBeenCalledTimes(1);
  });

  it('shows the current revision as "What it changed", whatever was picked before', async () => {
    rpc.template.get.mockResolvedValue({ revision: 3, text: 'text 3', updatedAt: null });
    rpc.template.history.mockResolvedValue([3, 2, 1].map((revision) => ({ revision, createdAt: new Date(0) })));
    const router = await open('/history?revision=1');
    fireEvent.click(await screen.findByRole('button', { name: 'Compared to current' }));
    await act(() => router.navigate({ to: '/history', search: { revision: 3 } }));
    expect(screen.getByRole('button', { name: 'What it changed' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Compared to current' }).getAttribute('aria-pressed')).toBe('false');
  });
});

it('never asks for fixes on a Conflict that was closed elsewhere', async () => {
  await open('/conflicts/c1');
  rpc.conflicts.resolve.mockRejectedValue(new ORPCError('NOT_FOUND', { defined: true }));
  await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Save and resolve' })));
  expect(screen.getByText(/already closed/)).toBeTruthy();
  expect(screen.queryByText(/Fix the issues/)).toBeNull();
});

