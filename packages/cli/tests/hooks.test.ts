import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MalformedHookConfig, opencodePlugin, piExtension, withAntigravityHook, withHook, withoutAntigravityHook, withoutHook,
} from '../src/hooks.js';
import { setup } from './harness.js';

const ours = { type: 'command', command: 'agentsync sync --hook claude', timeout: 10 } as const;
const ourGroup = { hooks: [ours] };
const otherGroup = { matcher: 'startup', hooks: [{ type: 'command', command: 'echo hello' }] };
/** A person's own handler that happens to mention the AgentSync command. */
const wrapper = { hooks: [{ type: 'command', command: 'audit-wrapper agentsync sync --hook claude; run-other-setup' }] };

describe('withHook', () => {
  it('adds a SessionStart hook to empty settings', () => {
    expect(withHook({}, ours)).toEqual({ hooks: { SessionStart: [ourGroup] } });
  });

  it('keeps other settings, other events and other SessionStart hooks', () => {
    const settings = {
      model: 'opus',
      hooks: { SessionStart: [otherGroup], Stop: [{ hooks: [{ type: 'command', command: 'bell' }] }] },
    };

    expect(withHook(settings, ours)).toEqual({
      model: 'opus',
      hooks: { SessionStart: [otherGroup, ourGroup], Stop: settings.hooks.Stop },
    });
  });

  it('is idempotent', () => {
    const once = withHook({ hooks: { SessionStart: [otherGroup] } }, ours);

    expect(withHook(once, ours)).toEqual(once);
  });

  it('replaces the hook it installed before instead of adding a second one', () => {
    const previous = { type: 'command', command: "'/old/node' '/old/agentsync/dist/index.js' sync --hook claude", timeout: 10 } as const;

    expect(withHook(withHook({}, previous), ours, previous)).toEqual({ hooks: { SessionStart: [ourGroup] } });
  });

  it('leaves a handler of the person’s own that mentions the AgentSync command', () => {
    expect(withHook({ hooks: { SessionStart: [wrapper] } }, ours)).toEqual({
      hooks: { SessionStart: [wrapper, ourGroup] },
    });
  });

  it('does not change its input', () => {
    const settings = { hooks: { SessionStart: [otherGroup] } };

    withHook(settings, ours);

    expect(settings).toEqual({ hooks: { SessionStart: [otherGroup] } });
  });
});

describe('withoutHook', () => {
  it('removes only the hook AgentSync installed and drops what it leaves empty', () => {
    const settings = withHook({ model: 'opus', hooks: { SessionStart: [otherGroup] } }, ours);

    expect(withoutHook(settings, ours)).toEqual({ model: 'opus', hooks: { SessionStart: [otherGroup] } });
    expect(withoutHook(withHook({ model: 'opus' }, ours), ours)).toEqual({ model: 'opus' });
  });

  it('keeps hooks a person put in the same group as ours', () => {
    const shared = { hooks: { SessionStart: [{ hooks: [ours, otherGroup.hooks[0]] }] } };

    expect(withoutHook(shared, ours)).toEqual({ hooks: { SessionStart: [{ hooks: [otherGroup.hooks[0]] }] } });
  });

  it('keeps a handler of the person’s own that mentions the AgentSync command', () => {
    const settings = { hooks: { SessionStart: [wrapper] } };

    expect(withoutHook(settings, ours)).toEqual(settings);
  });

  it('keeps our handler once the person has changed it', () => {
    const changed = { hooks: { SessionStart: [{ hooks: [{ ...ours, timeout: 30 }] }] } };

    expect(withoutHook(changed, ours)).toEqual(changed);
  });

  it('leaves settings without our hook unchanged', () => {
    const settings = { hooks: { SessionStart: [otherGroup] } };

    expect(withoutHook(settings, ours)).toEqual(settings);
    expect(withoutHook({}, ours)).toEqual({});
  });
});

describe('a hook config laid out in a way its agent can\'t read', () => {
  it('is refused, never crashed on or rewritten', () => {
    for (const settings of [null, [1, 2], 'text', { hooks: 'x' }, { hooks: [] }, { hooks: { SessionStart: {} } }, { hooks: { SessionStart: 'x' } }]) {
      expect(() => withHook(settings as never, ours), JSON.stringify(settings)).toThrow(MalformedHookConfig);
      expect(() => withoutHook(settings as never, ours), JSON.stringify(settings)).toThrow(MalformedHookConfig);
    }
    for (const config of [null, [1], { agentsync: 'x' }, { agentsync: [] }, { agentsync: { SessionStart: 'x' } }]) {
      expect(() => withAntigravityHook(config as never, ours), JSON.stringify(config)).toThrow(MalformedHookConfig);
      expect(() => withoutAntigravityHook(config as never, ours), JSON.stringify(config)).toThrow(MalformedHookConfig);
    }
  });

  it('keeps entries it can\'t read as they are, beside its own hook', () => {
    const odd = [null, 'echo hi', { matcher: 'startup' }, { hooks: 'x' }, { hooks: [null, 7, ours] }];
    const settings = { hooks: { SessionStart: odd } };

    const added = withHook(settings, ours);

    expect(added).toEqual({ hooks: { SessionStart: [null, 'echo hi', { matcher: 'startup' }, { hooks: 'x' }, { hooks: [null, 7] }, ourGroup] } });
    expect(withoutHook(added, ours)).toEqual({ hooks: { SessionStart: [null, 'echo hi', { matcher: 'startup' }, { hooks: 'x' }, { hooks: [null, 7] }] } });
    expect(withAntigravityHook({ agentsync: { SessionStart: [null, 'x'] } }, ours)).toEqual({ agentsync: { SessionStart: [null, 'x', ours] } });
    expect(withoutAntigravityHook({ agentsync: { SessionStart: [null, ours] } }, ours)).toEqual({ agentsync: { SessionStart: [null] } });
  });
});

describe('Antigravity hooks.json', () => {
  const agyOurs = { type: 'command', command: 'agentsync sync --hook antigravity', timeout: 10 } as const;
  const otherHook = { PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] }] };
  const customStart = { type: 'command', command: './my-init.sh' };

  it('adds a flat SessionStart handler under "agentsync" and keeps other named hooks', () => {
    expect(withAntigravityHook({}, agyOurs)).toEqual({ agentsync: { SessionStart: [agyOurs] } });
    expect(withAntigravityHook({ 'lint-checker': otherHook }, agyOurs)).toEqual({
      'lint-checker': otherHook,
      agentsync: { SessionStart: [agyOurs] },
    });
  });

  it('is idempotent and replaces the previous handler it installed', () => {
    const once = withAntigravityHook({ agentsync: { SessionStart: [customStart] } }, agyOurs);
    expect(withAntigravityHook(once, agyOurs)).toEqual(once);

    const previous = { type: 'command', command: "'/old/node' '/old/index.js' sync --hook antigravity", timeout: 10 } as const;
    expect(withAntigravityHook(withAntigravityHook({}, previous), agyOurs, previous)).toEqual({
      agentsync: { SessionStart: [agyOurs] },
    });
  });

  it('removes only the unchanged handler AgentSync installed and drops empty sections', () => {
    const config = withAntigravityHook({ 'lint-checker': otherHook }, agyOurs);
    expect(withoutAntigravityHook(config, agyOurs)).toEqual({ 'lint-checker': otherHook });
    expect(withoutAntigravityHook(withAntigravityHook({}, agyOurs), agyOurs)).toEqual({});

    const shared = { agentsync: { enabled: true, SessionStart: [customStart, agyOurs] } };
    expect(withoutAntigravityHook(shared, agyOurs)).toEqual({ agentsync: { enabled: true, SessionStart: [customStart] } });

    const edited = { agentsync: { SessionStart: [{ ...agyOurs, timeout: 30 }] } };
    expect(withoutAntigravityHook(edited, agyOurs)).toEqual(edited);
  });
});

describe('logout', () => {
  it.each([
    { agent: 'claude', file: '.claude/settings.json', theirs: { agentsync: 'my note' } },
    { agent: 'antigravity', file: '.gemini/config/hooks.json', theirs: { hooks: ['mine'] } },
  ])('removes the $agent hook beside a key only the other hook layout would reject', async ({ agent, file, theirs }) => {
    const t = setup();
    t.write(file, JSON.stringify(theirs));
    expect((await t.cli('init', '--yes', '--agent', agent, '--server', t.server.url)).code).toBe(0);
    expect(readFileSync(t.path(file), 'utf8')).toContain('sync --hook');

    const result = await t.cli('logout', '--json');

    expect(result.json()).toMatchObject({ removed: expect.arrayContaining([`~/${file}`]), kept: [] });
    expect(JSON.parse(readFileSync(t.path(file), 'utf8'))).toEqual(theirs);
  });
});

describe('piExtension', () => {
  type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

  /** Write the extension for `command` and import it the way pi does. */
  async function importExtension(command: string, timeoutMs?: number) {
    const file = join(mkdtempSync(join(tmpdir(), 'agentsync-pi-')), 'agentsync.ts');
    writeFileSync(file, piExtension(command, timeoutMs));
    return (await import(pathToFileURL(file).href)).default;
  }

  /** Load the extension for `command` and return the handlers it registered. */
  async function load(command: string, timeoutMs?: number) {
    const factory = await importExtension(command, timeoutMs);
    const handlers: Record<string, Handler> = {};
    await factory({ on: (event: string, handler: Handler) => void (handlers[event] = handler) });
    return handlers;
  }

  it('runs the hook before pi goes on, then tells the person and the model its line', async () => {
    const handlers = await load(`node -e "console.log('AgentSync: updated it')"`);
    const notices: string[] = [];

    handlers.session_start!({}, { hasUI: true, ui: { notify: (text: string) => notices.push(text) } });

    expect(notices).toEqual(['AgentSync: updated it']);
    expect(handlers.before_agent_start!({ systemPrompt: 'You are pi.' }, {})).toEqual({
      systemPrompt: 'You are pi.\n\nAgentSync: updated it',
    });
  });

  it('registers nothing when the hook prints nothing or cannot run', async () => {
    expect(await load('node -e ""')).toEqual({});
    expect(await load('agentsync-command-that-does-not-exist')).toEqual({});
  });

  it('lets pi go on at the deadline, and stops a hook that ignores SIGTERM', async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), 'agentsync-pi-')), 'pid');
    const stuck = `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`;
    const started = Date.now();

    // Through a shell, so the stuck process is the shell's child, as \`agentsync\` is in real use.
    const handlers = await load(`sh -c ${JSON.stringify(`node -e ${JSON.stringify(stuck)}`)}`, 500);

    expect(handlers).toEqual({});
    expect(Date.now() - started).toBeLessThan(3000);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  });

  it('keeps pi running when it cannot start taskkill on Windows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentsync-pi-'));
    const pidFile = join(dir, 'pid');
    const stuck = `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const systemRoot = process.env.SystemRoot;
    // The extension takes the Windows branch, but the command itself still runs here.
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const factory = await importExtension(`node -e ${JSON.stringify(stuck)}`, 300).finally(() =>
      Object.defineProperty(process, 'platform', platform),
    );
    process.env.SystemRoot = join(dir, 'no-windows-here');
    try {
      const handlers: Record<string, Handler> = {};
      await factory({ on: (event: string, handler: Handler) => void (handlers[event] = handler) });
      // Give taskkill's failed launch time to report its error, which must not be thrown.
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(handlers).toEqual({});
    } finally {
      if (systemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = systemRoot;
      process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
    }
  });

  it('keeps a character that arrives split across two chunks whole', async () => {
    const euro = [...Buffer.from('€')];
    const split = `process.stdout.write(Buffer.from('AgentSync: ')); process.stdout.write(Buffer.from([${euro[0]}]));`
      + ` setTimeout(() => process.stdout.write(Buffer.from([${euro.slice(1).join(', ')}])), 100)`;
    const handlers = await load(`node -e ${JSON.stringify(split)}`);

    expect(handlers.before_agent_start!({ systemPrompt: 'pi' }, {})).toEqual({ systemPrompt: 'pi\n\nAgentSync: €' });
  });

  it('keeps a command with quotes intact', () => {
    expect(piExtension(`'/opt/node' "/my dir/index.js" sync --hook pi`)).toContain(
      `const COMMAND = "'/opt/node' \\"/my dir/index.js\\" sync --hook pi";`,
    );
  });
});

describe('opencodePlugin', () => {
  type SystemPart = { type: 'text'; text: string };

  /** Write the plugin for `command` and import it the way OpenCode does. */
  async function importPlugin(command: string) {
    const file = join(mkdtempSync(join(tmpdir(), 'agentsync-opencode-')), 'agentsync.ts');
    writeFileSync(file, opencodePlugin(command));
    return (await import(pathToFileURL(file).href)).default;
  }

  /** Start the plugin the way OpenCode 2.x does, and return the session hooks it registered. */
  async function setUp(plugin: { setup: (ctx: unknown) => Promise<void> }) {
    const hooks: Record<string, (event: { system: SystemPart[] }) => void> = {};
    await plugin.setup({ session: { hook: async (name: string, run: (typeof hooks)[string]) => void (hooks[name] = run) } });
    return hooks;
  }

  it('runs the hook before OpenCode 1.x or 2.x goes on, then adds its line to the system prompt', async () => {
    const plugin = await importPlugin(`node -e "console.log('AgentSync: updated it')"`);

    const v1 = await plugin.server();
    const prompt = { system: ['You are OpenCode.'] };
    await v1['experimental.chat.system.transform']({}, prompt);
    expect(prompt.system).toEqual(['You are OpenCode.', 'AgentSync: updated it']);

    const v2 = await setUp(plugin);
    const context = { system: [{ type: 'text' as const, text: 'You are OpenCode.' }] };
    v2.context!(context);
    expect(context.system).toEqual([
      { type: 'text', text: 'You are OpenCode.' },
      { type: 'text', text: 'AgentSync: updated it' },
    ]);
  });

  it('adds nothing when the hook prints nothing', async () => {
    const plugin = await importPlugin('node -e ""');

    expect(await plugin.server()).toEqual({});
    expect(await setUp(plugin)).toEqual({});
  });
});
