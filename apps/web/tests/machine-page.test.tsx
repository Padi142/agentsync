// @vitest-environment jsdom
import { ORPCError } from '@orpc/client';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeMocks } from './route-mocks';

const { put, update, revoke } = vi.hoisted(() => ({ put: vi.fn(), update: vi.fn(), revoke: vi.fn() }));
vi.mock('@tanstack/react-router', () => routeMocks.module);
vi.mock('../src/rpc', () => ({ rpc: { variables: { put }, machines: { update, revoke } } }));

const { Route } = await import('../src/routes/_app/machines.$machineId');
const MachineRoute = (Route as unknown as { options: { component: ComponentType } }).options.component;

/** A Machine at Variables revision 1, as the route's loader returns it. */
const machine = (id: string, name: string, editor: string) => ({
  machine: { id, nickname: name, hostname: `${id}-host`, os: 'linux', targets: [], createdAt: new Date(0), lastSeenAt: null },
  variables: { machineId: id, variables: { editor }, revision: 1 },
  history: [] as { revision: number; variables: Record<string, string>; createdAt: Date }[],
  template: { revision: 0, text: '', updatedAt: null },
  skills: { settings: { autoUpdate: false }, skills: [], found: [], machines: [] },
});

beforeEach(() => { for (const mock of [put, update, revoke]) mock.mockReset(); });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Machine page', () => {
  it("shows the next Machine's own name and Variables, and saves them to that Machine", async () => {
    routeMocks.params = { machineId: 'a' };
    routeMocks.loaderData = machine('a', 'laptop-a', 'helix');
    const { rerender } = render(<MachineRoute />);

    // The router reuses the route component for another Machine at the same revision.
    routeMocks.params = { machineId: 'b' };
    routeMocks.loaderData = machine('b', 'server-b', 'vim');
    rerender(<MachineRoute />);

    expect(screen.getByLabelText<HTMLInputElement>('Nickname').value).toBe('server-b');
    const value = screen.getByLabelText<HTMLTextAreaElement>('Value of editor');
    expect(value.value).toBe('vim');

    put.mockResolvedValue({ machineId: 'b', variables: { editor: 'nano' }, revision: 2 });
    fireEvent.change(value, { target: { value: 'nano' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save Variables' })));
    expect(put).toHaveBeenCalledWith({ machineId: 'b', variables: { editor: 'nano' }, expectedRevision: 1 });
  });

  it('saves with a blank row still open, and leaves the blank row out', async () => {
    routeMocks.params = { machineId: 'a' };
    routeMocks.loaderData = machine('a', 'laptop-a', 'helix');
    render(<MachineRoute />);
    fireEvent.change(screen.getByLabelText('Value of editor'), { target: { value: 'zed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Variable' }));

    put.mockResolvedValue({ machineId: 'a', variables: { editor: 'zed' }, revision: 2 });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Save Variables' })));
    expect(put).toHaveBeenLastCalledWith({ machineId: 'a', variables: { editor: 'zed' }, expectedRevision: 1 });
  });

  it('keeps unsaved Variable edits when the same Machine loads a newer revision', () => {
    routeMocks.params = { machineId: 'a' };
    routeMocks.loaderData = machine('a', 'laptop-a', 'helix');
    const { rerender } = render(<MachineRoute />);
    fireEvent.change(screen.getByLabelText('Value of editor'), { target: { value: 'emacs' } });

    const newer = machine('a', 'laptop-a', 'vim');
    routeMocks.loaderData = { ...newer, variables: { ...newer.variables, revision: 2 } };
    rerender(<MachineRoute />);

    expect(screen.getByLabelText<HTMLTextAreaElement>('Value of editor').value).toBe('emacs');
    expect(screen.getByText(/Revision 2 was saved while you were editing/)).toBeTruthy();
  });

  it('saves a trimmed nickname for this Machine by its ID, and keeps the input when saving fails', async () => {
    routeMocks.params = { machineId: 'a' };
    const loaded = machine('a', 'laptop-a', 'helix');
    routeMocks.loaderData = loaded;
    render(<MachineRoute />);
    const input = screen.getByLabelText<HTMLInputElement>('Nickname');
    // Nothing to save until the nickname changes.
    expect(screen.queryByRole('button', { name: 'Save nickname' })).toBeNull();

    update.mockRejectedValueOnce(new Error('offline'));
    fireEvent.change(input, { target: { value: '  Work laptop ' } });
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save nickname' });
    await act(async () => fireEvent.click(save));
    expect(update).toHaveBeenCalledWith({ machineId: 'a', nickname: 'Work laptop' });
    expect(input.value).toBe('  Work laptop ');
    expect(screen.getByText(/Saving the nickname failed/)).toBeTruthy();

    update.mockResolvedValueOnce({ ...loaded.machine, nickname: 'Work laptop' });
    await act(async () => fireEvent.click(save));
    expect(input.value).toBe('Work laptop');
    expect(screen.getByText('Nickname saved.')).toBeTruthy();
  });

  it('deletes the Machine by its ID only once confirmed', async () => {
    routeMocks.params = { machineId: 'a' };
    routeMocks.loaderData = machine('a', 'laptop-a', 'helix');
    const navigate = vi.spyOn(routeMocks, 'navigate');
    render(<MachineRoute />);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Delete Machine' })));
    expect(confirm.mock.calls[0]![0]).toMatch(/^Delete laptop-a\?/);
    expect(revoke).not.toHaveBeenCalled();

    confirm.mockReturnValueOnce(true);
    revoke.mockResolvedValueOnce(undefined);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Delete Machine' })));
    expect(revoke).toHaveBeenCalledWith({ machineId: 'a' });
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ to: '/machines', search: { notice: 'deleted' } }));
  });

  it('saves no nickname that is unchanged, and stays busy until the page has the new one', async () => {
    routeMocks.params = { machineId: 'a' };
    routeMocks.loaderData = machine('a', 'laptop-a', 'helix');
    let reloaded!: () => void;
    const invalidate = vi.spyOn(routeMocks, 'invalidate').mockReturnValue(new Promise((resolve) => { reloaded = resolve; }));
    render(<MachineRoute />);
    const input = screen.getByLabelText<HTMLInputElement>('Nickname');
    await act(async () => fireEvent.submit(input.form!));
    expect(update).not.toHaveBeenCalled();

    update.mockResolvedValueOnce({ nickname: 'desk' });
    fireEvent.change(input, { target: { value: 'desk' } });
    await act(async () => fireEvent.submit(input.form!));
    expect(invalidate).toHaveBeenCalled();
    expect(input.disabled).toBe(true);
    await act(async () => reloaded());
    expect(input.disabled).toBe(false);
  });

  it('forgets that the nickname changed elsewhere once the edit is cancelled', () => {
    routeMocks.params = { machineId: 'a' };
    routeMocks.loaderData = machine('a', 'laptop-a', 'helix');
    const { rerender } = render(<MachineRoute />);
    const input = screen.getByLabelText('Nickname');
    fireEvent.change(input, { target: { value: 'mine' } });
    routeMocks.loaderData = machine('a', 'theirs', 'helix');
    rerender(<MachineRoute />);
    expect(screen.getByText(/saved nickname changed to/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.change(input, { target: { value: 'mine again' } });
    expect(screen.queryByText(/saved nickname changed to/)).toBeNull();
  });

  it('counts a row without a name or value as no change and no mistake', () => {
    routeMocks.params = { machineId: 'a' };
    routeMocks.loaderData = machine('a', 'laptop-a', 'helix');
    render(<MachineRoute />);
    fireEvent.click(screen.getByRole('button', { name: 'Add Variable' }));
    fireEvent.change(screen.getAllByLabelText('Variable name')[1]!, { target: { value: '  ' } });
    expect(screen.queryByText('Give this Variable a name.')).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save Variables' }).disabled).toBe(true);
  });

  it('restores a revision once per double click, and loads the newer one after a CONFLICT', async () => {
    routeMocks.params = { machineId: 'a' };
    routeMocks.loaderData = {
      ...machine('a', 'laptop-a', 'helix'),
      variables: { machineId: 'a', variables: { editor: 'helix' }, revision: 2 },
      history: [{ revision: 1, variables: { editor: 'vim' }, createdAt: new Date(0) }],
    };
    const invalidate = vi.spyOn(routeMocks, 'invalidate');
    render(<MachineRoute />);
    fireEvent.click(screen.getByRole('button', { name: /^Revision 1/ }));
    let fail!: (error: unknown) => void;
    put.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    const restore = screen.getByRole<HTMLButtonElement>('button', { name: 'Restore revision 1' });
    fireEvent.click(restore);
    expect(restore.disabled).toBe(true);
    fireEvent.click(restore);
    await act(async () => fail(new ORPCError('CONFLICT', { defined: true, data: { currentRevision: 3 } })));
    expect(put).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });
});
