// @vitest-environment jsdom
import { ORPCError } from '@orpc/client';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeMocks } from './route-mocks';

const { put, create } = vi.hoisted(() => ({ put: vi.fn(), create: vi.fn() }));
vi.mock('@tanstack/react-router', () => routeMocks.module);
vi.mock('../src/rpc', () => ({ rpc: { template: { put }, conflicts: { create } } }));

const { Route } = await import('../src/routes/_app/index');
const { conditionValues } = await import('../src/suggestions');
const Editor = (Route as unknown as { options: { component: ComponentType } }).options.component;

const data = (revision: number, text: string) => ({ template: { revision, text, updatedAt: null }, machines: [], variables: [] });
const machine = (id: string) => ({ id, nickname: id, hostname: id, os: 'linux' as const, createdAt: new Date(0), lastSeenAt: null, targets: [] });

beforeEach(() => {
  // jsdom has no execCommand, so inserting takes the editor's fallback path.
  document.execCommand = () => false;
  put.mockReset();
  create.mockReset();
});
afterEach(cleanup);

describe('Template editor', () => {
  it('keeps a stale save in charge: "discard and load" waits until the save is done', async () => {
    routeMocks.loaderData = data(1, 'base');
    const { rerender } = render(<Editor />);
    const editor = screen.getByLabelText<HTMLTextAreaElement>('Template');
    fireEvent.change(editor, { target: { value: 'mine' } });

    routeMocks.loaderData = data(2, 'theirs'); // Saved elsewhere while editing.
    rerender(<Editor />);
    let fail!: (error: unknown) => void;
    put.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    const discard = screen.getByRole('button', { name: /Discard my edits/ });
    expect(discard).toHaveProperty('disabled', true);
    fireEvent.click(discard);
    fireEvent.change(editor, { target: { value: 'typed during the save' } });
    expect(editor.value).toBe('mine');

    create.mockResolvedValue({ id: 'c1' });
    await act(async () => fail(new ORPCError('CONFLICT', { defined: true, data: { currentRevision: 2 } })));
    expect(create).toHaveBeenCalledWith({ baseRevision: 1, text: 'mine' });
  });

  it('inserts from the palette and the Insert menu where the caret was', async () => {
    routeMocks.loaderData = { ...data(1, 'Hello world'), machines: [machine('a'), machine('b')], variables: [{ editor: 'vim' }, {}] };
    render(<Editor />);
    const editor = screen.getByLabelText<HTMLTextAreaElement>('Template');

    // A condition wraps the selection: pick the Variable, the comparison, then click a value.
    const palette = within(screen.getByRole('region', { name: 'Insert at the caret' }));
    // jsdom has no Popover API, so the open list still counts as hidden there.
    const pickVariable = (name: string) => {
      fireEvent.click(palette.getByRole('combobox', { name: 'Variable' }));
      fireEvent.click(screen.getByRole('option', { hidden: true, name: new RegExp(`^${name.replace('.', '\\.')}`) }));
    };
    editor.setSelectionRange(6, 11);
    pickVariable('agent');
    fireEvent.click(palette.getByRole('button', { name: 'is not' }));
    fireEvent.click(palette.getByRole('button', { name: 'codex' }));
    await act(async () => new Promise(requestAnimationFrame));
    expect(editor.value).toBe('Hello {{if agent != "codex"}}world{{end}}');

    // Your own Variables are offered too, and say where they are set.
    editor.setSelectionRange(5, 5);
    fireEvent.click(screen.getByRole('button', { name: 'Insert' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /\{\{editor\}\}.*Set on 1 of 2 Machines/ }));
    await act(async () => new Promise(requestAnimationFrame));
    expect(editor.value).toBe('Hello{{editor}} {{if agent != "codex"}}world{{end}}');
    expect(screen.queryByRole('menu')).toBeNull();

    // On an empty line, or around whole lines, a block's tags get lines of their own.
    fireEvent.change(editor, { target: { value: 'one\n\ntwo\nthree\n' } });
    editor.setSelectionRange(4, 4);
    pickVariable('machine.os');
    fireEvent.click(palette.getByRole('button', { name: 'is' }));
    fireEvent.click(palette.getByRole('button', { name: 'linux' }));
    await act(async () => new Promise(requestAnimationFrame));
    expect(editor.value).toBe('one\n{{if machine.os == "linux"}}\n\n{{end}}\ntwo\nthree\n');
    const two = editor.value.indexOf('two');
    editor.setSelectionRange(two, editor.value.length);
    fireEvent.click(palette.getByRole('button', { name: 'macos' }));
    await act(async () => new Promise(requestAnimationFrame));
    expect(editor.value).toBe('one\n{{if machine.os == "linux"}}\n\n{{end}}\n{{if machine.os == "macos"}}\ntwo\nthree\n{{end}}\n');
  });

  it('offers the values a condition can compare with, and completes the quote', async () => {
    routeMocks.loaderData = { ...data(1, ''), machines: [machine('alpha'), machine('beta')], variables: [{}, {}] };
    render(<Editor />);
    const editor = screen.getByLabelText<HTMLTextAreaElement>('Template');

    // Inside an existing value: replace it and keep the closing quote.
    fireEvent.change(editor, { target: { value: '{{if machine.nickname == "zzz" }}' } });
    editor.setSelectionRange(26, 26);
    fireEvent.select(editor);
    const values = screen.getByRole('listbox', { name: 'Values of machine.nickname' });
    expect(within(values).getAllByRole('option').map((o) => o.querySelector('code')?.textContent)).toEqual(['alpha', 'beta']);
    fireEvent.click(within(values).getByRole('option', { name: /beta/ }));
    await act(async () => new Promise(requestAnimationFrame));
    expect(editor.value).toBe('{{if machine.nickname == "beta" }}');

    // A fresh value gets its quote and braces; every OS is offered, used or not.
    fireEvent.change(editor, { target: { value: '{{if machine.os != "w' } });
    const os = screen.getByRole('listbox', { name: 'Values of machine.os' });
    expect(within(os).getByRole('option', { name: /windows.*No Machine yet/ })).toBeTruthy();
    fireEvent.keyDown(editor, { key: 'Enter' });
    await act(async () => new Promise(requestAnimationFrame));
    expect(editor.value).toBe('{{if machine.os != "windows"}}');
  });

  it('completes names and values anywhere in a compound condition', async () => {
    routeMocks.loaderData = { ...data(1, ''), machines: [machine('alpha')], variables: [{}] };
    render(<Editor />);
    const editor = screen.getByLabelText<HTMLTextAreaElement>('Template');
    const listbox = (name: string) => screen.queryByRole('listbox', { name });

    // After && (and !, or a parenthesis) a name is offered, and accepting it starts the comparison.
    fireEvent.change(editor, { target: { value: '{{if agent == "pi" && !(machine.o' } });
    fireEvent.keyDown(editor, { key: 'Enter' });
    await act(async () => new Promise(requestAnimationFrame));
    expect(editor.value).toBe('{{if agent == "pi" && !(machine.os == "');
    expect(within(listbox('Values of machine.os')!).getByRole('option', { name: /linux/ })).toBeTruthy();

    // {{else if}} completes like {{if}}; nothing is offered where an operator belongs.
    fireEvent.change(editor, { target: { value: '{{else if machine.os == "l' } });
    expect(listbox('Values of machine.os')).toBeTruthy();
    fireEvent.change(editor, { target: { value: '{{if agent ' } });
    expect(listbox('Variables')).toBeNull();

    // Inside an in [...] list only the value is closed, so the list can go on.
    fireEvent.change(editor, { target: { value: '{{if machine.os in ["macos", "l' } });
    fireEvent.keyDown(editor, { key: 'Enter' });
    await act(async () => new Promise(requestAnimationFrame));
    expect(editor.value).toBe('{{if machine.os in ["macos", "linux"');
  });

  // `|` is the caret; accepting takes the first suggestion.
  it.each([
    ['an unclosed value before }}', '{{if machine.os == "w|}} say "hi"', '{{if machine.os == "windows"}} say "hi"'],
    ['an unclosed value before another comparison', '{{if machine.os == "w| && agent == "pi"}}', '{{if machine.os == "windows" && agent == "pi"}}'],
    ['an unclosed value in a list', '{{if machine.os in ["w|]}}x{{end}}', '{{if machine.os in ["windows"]}}x{{end}}'],
    ['an unclosed value before another in the list', '{{if machine.os in ["w|, "linux"]}}', '{{if machine.os in ["windows", "linux"]}}'],
    ['a closed value holding a delimiter', '{{if machine.os == "w|]b" }}', '{{if machine.os == "windows" }}'],
    ['a name before `in`', '{{if machine.o| in ["macos"]}}', '{{if machine.os in ["macos"]}}'],
    ['a name before `matches`', '{{if machine.o| matches "mac"}}', '{{if machine.os matches "mac"}}'],
  ])('completes %s without touching what follows', async (_, typed, completed) => {
    routeMocks.loaderData = { ...data(1, ''), machines: [machine('alpha')], variables: [{}] };
    render(<Editor />);
    const editor = screen.getByLabelText<HTMLTextAreaElement>('Template');
    const caret = typed.indexOf('|');
    fireEvent.change(editor, { target: { value: typed.replace('|', '') } });
    editor.setSelectionRange(caret, caret);
    fireEvent.select(editor);
    fireEvent.keyDown(editor, { key: 'Enter' });
    await act(async () => new Promise(requestAnimationFrame));
    expect(editor.value).toBe(completed);
  });

  it('opens the condition builder on its first control, and Escape closes it', () => {
    routeMocks.loaderData = data(1, '');
    render(<Editor />);
    fireEvent.click(screen.getByRole('button', { name: 'Insert' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Text for some Machines/ }));
    const dialog = screen.getByRole('dialog', { name: 'Insert a condition' });
    expect(document.activeElement).toBe(within(dialog).getByRole('combobox', { name: 'Variable' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps a dropdown open while its own list scrolls, and closes it when the page does', () => {
    routeMocks.loaderData = data(1, '');
    render(<Editor />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Variable' }));
    const list = () => document.querySelector('.select-list');
    fireEvent.scroll(list()!);
    expect(list()).toBeTruthy();
    fireEvent.scroll(document);
    expect(list()).toBeNull();
  });
});

it('suggests values for Variables named like Object members', () => {
  const variables: Record<string, string>[] = [JSON.parse('{"toString":"a","__proto__":"b"}'), {}];
  const values = conditionValues([machine('one'), machine('two')], variables);
  expect(values.toString).toEqual([{ name: 'a', description: 'Set on one' }]);
  expect(Object.hasOwn(values, '__proto__')).toBe(true);
  expect(Object.keys(values)).toContain('__proto__');
});
