import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setup } from './harness.js';

const SKILLS = ['agentsync-instructions', 'agentsync-skills', 'agentsync-spaces'];
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe('init', () => {
  it('registers the Machine with the device flow and keeps its token private', async () => {
    const t = setup();
    mkdirSync(t.path('.claude'));

    const result = await t.cli('init', '--yes', '--server', t.server.url);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('ABCD-EFGH');
    expect(result.stdout).toContain(`${t.server.url}/device?code=ABCD-EFGH`);
    const [machine] = t.server.state.machines.values();
    expect(machine).toMatchObject({
      nickname: 'laptop',
      hostname: 'laptop',
      os: 'linux',
      targets: [{ path: '~/.claude/CLAUDE.md', agent: 'claude' }],
    });
    const configFile = t.path('.config/agentsync/config.json');
    expect(statSync(configFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(configFile, 'utf8'))).toMatchObject({
      server: t.server.url,
      machineId: machine!.id,
    });
  });

  it.each(['denied', 'expired', 'invalid'] as const)('exits with the auth code when registration is %s', async (status) => {
    const t = setup();
    mkdirSync(t.path('.claude'));
    t.server.state.nextDevice = status === 'invalid' ? 'used' : status;

    const result = await t.cli('init', '--yes', '--json', '--server', t.server.url);

    expect(result.code).toBe(5);
    expect(result.json()).toMatchObject({ ok: false, error: { status } });
    // The code is dead, so it is not offered again.
    expect(result.json().error.userCode).toBeUndefined();
    expect(t.server.state.machines.size).toBe(0);
  });

  it('with --no-wait prints the code and exits, and the next init finishes registering', async () => {
    const t = setup();
    mkdirSync(t.path('.codex'));

    const started = await t.cli('init', '--yes', '--json', '--no-wait', '--server', t.server.url);

    expect(started.code).toBe(0);
    expect(started.json()).toMatchObject({
      status: 'pending',
      userCode: 'ABCD-EFGH',
      verificationUri: `${t.server.url}/device?code=ABCD-EFGH`,
    });
    expect(t.server.state.machines.size).toBe(0);

    const finished = await t.cli('init', '--yes', '--json');

    expect(finished.code).toBe(0);
    expect([...t.server.state.machines.values()]).toMatchObject([
      { targets: [{ path: '~/.codex/AGENTS.md', agent: 'codex' }] },
    ]);
  });

  it('waits the interval each pending poll asks for', async () => {
    const t = setup();
    mkdirSync(t.path('.claude'));
    t.server.state.nextDevice = 'pending';

    const result = await t.cli('init', '--yes', '--server', t.server.url);

    expect(result.code).toBe(0);
    expect(t.sleeps).toEqual([1000, 7000]);
  });

  it('refuses a relative --target path, which would point somewhere else in every project', async () => {
    const t = setup();

    const result = await t.cli('init', '--yes', '--server', t.server.url, '--target', 'codex=AGENTS.md');

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('absolute');
    expect(t.server.state.machines.size).toBe(0);
  });

  it('stores a --target whose folder name starts with two dots relative to home', async () => {
    const t = setup();

    await t.cli('init', '--yes', '--server', t.server.url, '--target', `gemini=${t.path('..dots/GEMINI.md')}`);

    const [machine] = t.server.state.machines.values();
    expect(machine?.targets).toEqual([{ path: '~/..dots/GEMINI.md', agent: 'gemini' }]);
  });

  it('refuses to run without a server', async () => {
    const t = setup();
    mkdirSync(t.path('.claude'));

    const result = await t.cli('init', '--yes');

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--server');
  });

  describe('on the first Machine of an account', () => {
    it('imports the largest existing Target as Template revision 1, and treats the others as Drift', async () => {
      const t = setup();
      t.write('.codex/AGENTS.md', '# My rules\n\nAlways use pnpm.\n');
      t.write('.claude/CLAUDE.md', '@~/.agents/AGENTS.md\n');

      const result = await t.cli('init', '--yes', '--json', '--server', t.server.url);

      expect(t.server.state.template).toMatchObject({ revision: 1, text: '# My rules\n\nAlways use pnpm.\n' });
      expect(result.code).toBe(3);
      expect(result.json()).toMatchObject({
        imported: '~/.codex/AGENTS.md',
        targets: [
          { path: '~/.claude/CLAUDE.md', status: 'drift' },
          { path: '~/.codex/AGENTS.md', status: 'unchanged' },
        ],
      });
      expect(readFileSync(t.path('.claude/CLAUDE.md'), 'utf8')).toBe('@~/.agents/AGENTS.md\n');
    });

    it('imports the file given with --import, keeping a literal {{ literal', async () => {
      const t = setup();
      mkdirSync(t.path('.claude'));
      t.write('notes/AGENTS.md', 'Use {{name}} in Handlebars.\n');

      const result = await t.cli('init', '--yes', '--server', t.server.url, '--import', '~/notes/AGENTS.md');

      expect(result.code).toBe(0);
      expect(t.server.state.template.text).toBe('Use \\{{name}} in Handlebars.\n');
      expect(readFileSync(t.path('.claude/CLAUDE.md'), 'utf8')).toBe('Use {{name}} in Handlebars.\n');
    });
  });

  it('on a later Machine treats a different existing file as Drift, which --overwrite backs up', async () => {
    const t = setup();
    t.server.putTemplate('The Template\n');
    t.write('.claude/CLAUDE.md', 'old notes\n');

    const result = await t.cli('init', '--yes', '--overwrite', '--server', t.server.url);

    expect(result.code).toBe(0);
    expect(t.server.state.template.revision).toBe(1);
    expect(readFileSync(t.path('.claude/CLAUDE.md'), 'utf8')).toBe('The Template\n');
    expect(readFileSync(t.path('.claude/CLAUDE.md.agentsync-backup'), 'utf8')).toBe('old notes\n');
  });

  it('saves Variables given with --var', async () => {
    const t = setup();
    mkdirSync(t.path('.claude'));
    t.server.putTemplate('editor: {{editor}}\n');

    const result = await t.cli('init', '--yes', '--server', t.server.url, '--var', 'editor=vim', '--var', 'shell=fish');

    expect(result.code).toBe(0);
    const [variables] = t.server.state.variables.values();
    expect(variables).toEqual({ variables: { editor: 'vim', shell: 'fish' }, revision: 1 });
    expect(readFileSync(t.path('.claude/CLAUDE.md'), 'utf8')).toBe('editor: vim\n');
  });

  it('asks for the Variables the Template uses at a terminal', async () => {
    const t = setup();
    mkdirSync(t.path('.claude'));
    t.server.putTemplate('editor: {{editor}}{{if os == "x"}}{{shell}}{{end}}\n');
    t.answer('', 'claude', 'vim', '', '');

    const result = await t.cli('init', '--server', t.server.url);

    expect(result.code).toBe(0);
    const [variables] = t.server.state.variables.values();
    expect(variables?.variables).toEqual({ editor: 'vim' });
  });

  it('asks for a Variable named like an Object.prototype member', async () => {
    const t = setup();
    mkdirSync(t.path('.claude'));
    t.server.putTemplate('{{constructor}}\n');
    t.answer('', 'claude', 'acme', '', '');

    const result = await t.cli('init', '--server', t.server.url);

    expect(result.code).toBe(0);
    expect(readFileSync(t.path('.claude/CLAUDE.md'), 'utf8')).toBe('acme\n');
  });

  it('installs the SessionStart hooks and the agentsync skills for each agent', async () => {
    const t = setup();
    mkdirSync(t.path('.claude'));
    mkdirSync(t.path('.codex'));
    t.write('.claude/settings.json', JSON.stringify({ model: 'opus' }));

    const result = await t.cli('init', '--yes', '--server', t.server.url);

    expect(result.code).toBe(0);
    const claude = JSON.parse(readFileSync(t.path('.claude/settings.json'), 'utf8'));
    expect(claude).toMatchObject({ model: 'opus', hooks: { SessionStart: [{ hooks: [{ command: 'agentsync sync --hook claude' }] }] } });
    const codex = JSON.parse(readFileSync(t.path('.codex/hooks.json'), 'utf8'));
    expect(codex).toMatchObject({ hooks: { SessionStart: [{ hooks: [{ command: 'agentsync sync --hook codex' }] }] } });
    expect(result.stderr).toContain('/hooks');
    for (const name of SKILLS) {
      expect(readFileSync(t.path(`.claude/skills/${name}/SKILL.md`), 'utf8')).toContain(`name: ${name}\n`);
      expect(readFileSync(t.path(`.agents/skills/${name}/SKILL.md`), 'utf8')).toContain(`name: ${name}\n`);
    }
  });

  it('sets up pi with an extension as its hook, sharing the skill with Codex', async () => {
    const t = setup();
    mkdirSync(t.path('.pi/agent'), { recursive: true });
    mkdirSync(t.path('.codex'));

    const result = await t.cli('init', '--yes', '--json', '--server', t.server.url);

    expect(result.code).toBe(0);
    const [machine] = t.server.state.machines.values();
    expect(machine!.targets).toContainEqual({ path: '~/.pi/agent/AGENTS.md', agent: 'pi' });
    const extension = readFileSync(t.path('.pi/agent/extensions/agentsync.ts'), 'utf8');
    expect(extension).toContain('const COMMAND = "agentsync sync --hook pi";');
    expect(result.json()).toMatchObject({
      hooks: ['~/.codex/hooks.json', '~/.pi/agent/extensions/agentsync.ts'],
      skills: SKILLS.map((name) => `~/.agents/skills/${name}/SKILL.md`),
    });
  });

  it('expands a leading ~ in $PI_CODING_AGENT_DIR, as pi does', async () => {
    const t = setup({ env: { PI_CODING_AGENT_DIR: '~/custom-pi' } });
    mkdirSync(t.path('custom-pi'));

    const result = await t.cli('init', '--yes', '--server', t.server.url);

    expect(result.code).toBe(0);
    const [machine] = t.server.state.machines.values();
    expect(machine!.targets).toEqual([{ path: '~/custom-pi/AGENTS.md', agent: 'pi' }]);
    expect(existsSync(t.path('custom-pi/extensions/agentsync.ts'))).toBe(true);
  });

  it('sets up OpenCode with a plugin as its hook, sharing the skill with Codex', async () => {
    const t = setup();
    mkdirSync(t.path('.config/opencode'), { recursive: true });
    mkdirSync(t.path('.codex'));

    const result = await t.cli('init', '--yes', '--json', '--server', t.server.url);

    expect(result.code).toBe(0);
    const [machine] = t.server.state.machines.values();
    expect(machine!.targets).toContainEqual({ path: '~/.config/opencode/AGENTS.md', agent: 'opencode' });
    const plugin = readFileSync(t.path('.config/opencode/plugins/agentsync.ts'), 'utf8');
    expect(plugin).toContain('const COMMAND = "agentsync sync --hook opencode";');
    expect(result.json()).toMatchObject({
      hooks: ['~/.codex/hooks.json', '~/.config/opencode/plugins/agentsync.ts'],
      skills: SKILLS.map((name) => `~/.agents/skills/${name}/SKILL.md`),
    });
  });

  it('finds OpenCode where OpenCode looks: $OPENCODE_CONFIG_DIR, else $XDG_CONFIG_HOME/opencode', async () => {
    const xdgHome = mkdtempSync(join(tmpdir(), 'agentsync-xdg-'));
    mkdirSync(join(xdgHome, 'opencode'));
    const xdg = setup({ env: { XDG_CONFIG_HOME: xdgHome } });
    expect((await xdg.cli('init', '--yes', '--server', xdg.server.url)).code).toBe(0);
    expect([...xdg.server.state.machines.values()][0]!.targets).toEqual([
      { path: join(xdgHome, 'opencode', 'AGENTS.md'), agent: 'opencode' },
    ]);

    // $OPENCODE_CONFIG_DIR wins over an XDG opencode directory that exists too.
    const otherXdg = mkdtempSync(join(tmpdir(), 'agentsync-xdg-'));
    mkdirSync(join(otherXdg, 'opencode'));
    const dir = mkdtempSync(join(tmpdir(), 'agentsync-opencode-'));
    const custom = setup({ env: { OPENCODE_CONFIG_DIR: dir, XDG_CONFIG_HOME: otherXdg } });
    expect((await custom.cli('init', '--yes', '--server', custom.server.url)).code).toBe(0);
    expect([...custom.server.state.machines.values()][0]!.targets).toEqual([{ path: join(dir, 'AGENTS.md'), agent: 'opencode' }]);
    expect(existsSync(join(dir, 'plugins', 'agentsync.ts'))).toBe(true);
  });

  it('sets up Antigravity with AGENTS.md, hooks.json and skills under ~/.gemini/config, and cleans up on logout', async () => {
    const t = setup();
    mkdirSync(t.path('.gemini/antigravity-cli'), { recursive: true });
    t.write('.gemini/config/hooks.json', JSON.stringify({ other: { Stop: [{ type: 'command', command: './done.sh' }] } }));

    const result = await t.cli('init', '--yes', '--json', '--server', t.server.url);

    expect(result.code).toBe(0);
    const [machine] = t.server.state.machines.values();
    expect(machine!.targets).toEqual([{ path: '~/.gemini/config/AGENTS.md', agent: 'antigravity' }]);
    const hooks = JSON.parse(readFileSync(t.path('.gemini/config/hooks.json'), 'utf8'));
    expect(hooks).toEqual({
      other: { Stop: [{ type: 'command', command: './done.sh' }] },
      agentsync: { SessionStart: [{ type: 'command', command: 'agentsync sync --hook antigravity', timeout: 10 }] },
    });
    for (const name of SKILLS) {
      expect(readFileSync(t.path(`.gemini/config/skills/${name}/SKILL.md`), 'utf8')).toContain(`name: ${name}\n`);
    }

    const out = await t.cli('logout', '--json');
    expect(out.code).toBe(0);
    expect(JSON.parse(readFileSync(t.path('.gemini/config/hooks.json'), 'utf8'))).toEqual({
      other: { Stop: [{ type: 'command', command: './done.sh' }] },
    });
    for (const name of SKILLS) {
      expect(existsSync(t.path(`.gemini/config/skills/${name}/SKILL.md`))).toBe(false);
    }
  });

  it('does not treat a bare ~/.gemini directory (Gemini CLI only) as Antigravity', async () => {
    const t = setup();
    mkdirSync(t.path('.gemini'));
    mkdirSync(t.path('.claude'));

    const result = await t.cli('init', '--yes', '--server', t.server.url);

    expect(result.code).toBe(0);
    const [machine] = t.server.state.machines.values();
    expect(machine!.targets).toEqual([{ path: '~/.claude/CLAUDE.md', agent: 'claude' }]);
  });

  it('detects multiple Claude Code instances (sibling ~/.claude* and T3 Code homePath) and installs hooks and skills in each', async () => {
    const t = setup();
    mkdirSync(t.path('.claude'));
    t.write('.claude_personal/settings.json', JSON.stringify({ theme: 'dark' }));
    // Unrelated ~/.claude* directory with no Claude Code markers is ignored.
    mkdirSync(t.path('.claude-unrelated'));
    // A T3 Code configured Claude Code instance outside ~/.claude*.
    mkdirSync(t.path('work-claude'));
    t.write(
      '.t3/userdata/settings.json',
      JSON.stringify({
        providerInstances: {
          claudeAgent_2: { driver: 'claudeAgent', enabled: true, config: { homePath: '~/.claude_personal' } },
          claudeAgent_work: { driver: 'claudeAgent', enabled: true, config: { homePath: '~/work-claude' } },
          claudeAgent_disabled: { driver: 'claudeAgent', enabled: false, config: { homePath: '~/disabled-claude' } },
        },
      }),
    );
    mkdirSync(t.path('disabled-claude'));
    t.server.putTemplate('# Shared rules\n');

    const result = await t.cli('init', '--yes', '--json', '--server', t.server.url);

    expect(result.code).toBe(0);
    const [machine] = t.server.state.machines.values();
    expect(machine!.targets).toEqual([
      { path: '~/.claude/CLAUDE.md', agent: 'claude' },
      { path: '~/.claude_personal/CLAUDE.md', agent: 'claude' },
      { path: '~/work-claude/CLAUDE.md', agent: 'claude' },
    ]);
    for (const dir of ['.claude', '.claude_personal', 'work-claude']) {
      expect(readFileSync(t.path(`${dir}/CLAUDE.md`), 'utf8')).toBe('# Shared rules\n');
      const settings = JSON.parse(readFileSync(t.path(`${dir}/settings.json`), 'utf8'));
      expect(settings.hooks.SessionStart).toEqual([
        { hooks: [{ type: 'command', command: 'agentsync sync --hook claude', timeout: 10 }] },
      ]);
      for (const name of SKILLS) {
        expect(readFileSync(t.path(`${dir}/skills/${name}/SKILL.md`), 'utf8')).toContain(`name: ${name}\n`);
      }
    }
    expect(JSON.parse(readFileSync(t.path('.claude_personal/settings.json'), 'utf8')).theme).toBe('dark');

    // Logout removes hooks and bundled skills from every instance.
    expect((await t.cli('logout')).code).toBe(0);
    for (const dir of ['.claude', '.claude_personal', 'work-claude']) {
      const settings = JSON.parse(readFileSync(t.path(`${dir}/settings.json`), 'utf8'));
      expect(settings.hooks).toBeUndefined();
      for (const name of SKILLS) {
        expect(existsSync(t.path(`${dir}/skills/${name}/SKILL.md`))).toBe(false);
      }
    }
  });

  it('keeps non-Claude hooks in the agent home when a custom --target path is given', async () => {
    const t = setup();
    mkdirSync(t.path('dotfiles'));

    const result = await t.cli('init', '--yes', '--server', t.server.url, '--target', 'codex=~/dotfiles/AGENTS.md');

    expect(result.code).toBe(0);
    expect(existsSync(t.path('dotfiles/hooks.json'))).toBe(false);
    expect(JSON.parse(readFileSync(t.path('.codex/hooks.json'), 'utf8'))).toMatchObject({
      hooks: { SessionStart: [{ hooks: [{ command: 'agentsync sync --hook codex' }] }] },
    });
  });

  it('with --agent claude includes a not-yet-existing CLAUDE_CONFIG_DIR even when ~/.claude exists', async () => {
    const t = setup({ env: { CLAUDE_CONFIG_DIR: '~/brand-new-claude' } });
    mkdirSync(t.path('.claude'));

    const result = await t.cli('init', '--yes', '--server', t.server.url, '--agent', 'claude');

    expect(result.code).toBe(0);
    const [machine] = t.server.state.machines.values();
    expect(machine!.targets).toEqual([
      { path: '~/.claude/CLAUDE.md', agent: 'claude' },
      { path: '~/brand-new-claude/CLAUDE.md', agent: 'claude' },
    ]);
  });

  it('with --agent claude does not duplicate a CLAUDE_CONFIG_DIR symlink pointing at ~/.claude', async () => {
    const t = setup({ env: { CLAUDE_CONFIG_DIR: '~/claude-alias' } });
    mkdirSync(t.path('.claude'));
    symlinkSync(t.path('.claude'), t.path('claude-alias'));

    const result = await t.cli('init', '--yes', '--server', t.server.url, '--agent', 'claude');

    expect(result.code).toBe(0);
    const [machine] = t.server.state.machines.values();
    expect(machine!.targets).toEqual([{ path: '~/.claude/CLAUDE.md', agent: 'claude' }]);
  });

  it('leaves a pi extension AgentSync did not write alone, and says so', async () => {
    const t = setup();
    t.write('.pi/agent/extensions/agentsync.ts', 'export default function () {}\n');

    const result = await t.cli('init', '--yes', '--json', '--server', t.server.url);

    expect(result.code).toBe(0);
    expect(readFileSync(t.path('.pi/agent/extensions/agentsync.ts'), 'utf8')).toBe('export default function () {}\n');
    expect(result.json()).toMatchObject({ hooks: [], hooksLeftAlone: ['~/.pi/agent/extensions/agentsync.ts'] });
    expect(result.stderr).toContain('~/.pi/agent/extensions/agentsync.ts');
  });

  it('refuses a hook config not laid out as the agent reads it, and leaves it as it was', async () => {
    const t = setup();
    // Not something Claude Code reads: merging into it would have turned "hooks" into {"0": "o", "1": "n", …}.
    t.write('.claude/settings.json', JSON.stringify({ model: 'opus', hooks: 'none' }));

    const result = await t.cli('init', '--yes', '--json', '--server', t.server.url);

    expect(result.code).toBe(1);
    expect(result.json().error.message).toContain('~/.claude/settings.json can\'t take the AgentSync hook: "hooks" is not an object');
    expect(JSON.parse(readFileSync(t.path('.claude/settings.json'), 'utf8'))).toEqual({ model: 'opus', hooks: 'none' });
  });

  it('with --no-hooks and --no-skill installs neither', async () => {
    const t = setup();
    mkdirSync(t.path('.claude'));

    await t.cli('init', '--yes', '--no-hooks', '--no-skill', '--server', t.server.url);

    expect(existsSync(t.path('.claude/settings.json'))).toBe(false);
    expect(existsSync(t.path('.claude/skills'))).toBe(false);
  });

  it('run again on a registered Machine updates its Targets instead of registering again', async () => {
    const t = setup();
    mkdirSync(t.path('.claude'));
    await t.cli('init', '--yes', '--server', t.server.url);
    mkdirSync(t.path('.codex'));

    const result = await t.cli('init', '--yes');

    expect(result.code).toBe(0);
    expect(t.server.state.machines.size).toBe(1);
    const [machine] = t.server.state.machines.values();
    expect(machine!.targets.map((target) => target.agent)).toEqual(['claude', 'codex']);
  });

  it('keeps settings files private: an existing mode is kept, new files and the config directory are owner-only', async () => {
    const t = setup();
    mkdirSync(t.path('.codex'));
    t.write('.claude/settings.json', JSON.stringify({ env: { SECRET: 'x' } }));
    chmodSync(t.path('.claude/settings.json'), 0o600);
    mkdirSync(t.path('.config/agentsync'), { recursive: true, mode: 0o755 });
    chmodSync(t.path('.config/agentsync'), 0o755);

    const result = await t.cli('init', '--yes', '--server', t.server.url);

    expect(result.code).toBe(0);
    const mode = (path: string) => statSync(t.path(path)).mode & 0o777;
    expect(mode('.claude/settings.json')).toBe(0o600);
    expect(mode('.codex/hooks.json')).toBe(0o600);
    expect(mode('.config/agentsync')).toBe(0o700);
    expect(mode('.config/agentsync/config.json')).toBe(0o600);
  });

  describe('the agentsync skills', () => {
    const configFile = (t: ReturnType<typeof setup>) => t.path('.config/agentsync/config.json');
    /** Register with Claude Code, then put `text` where the legacy `agentsync` skill lives, recorded as if AgentSync wrote `recorded`. */
    async function withLegacySkill(text: string, recorded = text) {
      const t = setup();
      mkdirSync(t.path('.claude'));
      await t.cli('init', '--yes', '--server', t.server.url);
      const file = t.path('.claude/skills/agentsync/SKILL.md');
      t.write('.claude/skills/agentsync/SKILL.md', text);
      const config = JSON.parse(readFileSync(configFile(t), 'utf8'));
      config.skills[file] = sha256(recorded);
      t.write('.config/agentsync/config.json', JSON.stringify(config));
      return { t, file };
    }

    it('leaves a skill file AgentSync did not write alone, and says so', async () => {
      const t = setup();
      t.write('.claude/skills/agentsync-spaces/SKILL.md', '---\nname: agentsync-spaces\n---\nmy own notes\n');

      const result = await t.cli('init', '--yes', '--json', '--server', t.server.url);

      expect(result.code).toBe(0);
      expect(readFileSync(t.path('.claude/skills/agentsync-spaces/SKILL.md'), 'utf8')).toContain('my own notes');
      expect(result.json()).toMatchObject({
        skills: ['~/.claude/skills/agentsync-instructions/SKILL.md', '~/.claude/skills/agentsync-skills/SKILL.md'],
        skillsLeftAlone: ['~/.claude/skills/agentsync-spaces/SKILL.md'],
      });
      expect(result.stderr).toContain('~/.claude/skills/agentsync-spaces/SKILL.md');
    });

    it('updates a skill file that is unchanged since AgentSync wrote it', async () => {
      const t = setup();
      mkdirSync(t.path('.claude'));
      await t.cli('init', '--yes', '--server', t.server.url);
      const config = JSON.parse(readFileSync(configFile(t), 'utf8'));
      const file = t.path('.claude/skills/agentsync-skills/SKILL.md');
      // As if an older AgentSync had written an older skill.
      t.write('.claude/skills/agentsync-skills/SKILL.md', 'old skill\n');
      config.skills[file] = sha256('old skill\n');
      t.write('.config/agentsync/config.json', JSON.stringify(config));

      const result = await t.cli('init', '--yes');

      expect(result.code).toBe(0);
      expect(readFileSync(file, 'utf8')).toContain('name: agentsync-skills\n');
    });

    it('removes the legacy agentsync skill while it is still what AgentSync wrote', async () => {
      const { t, file } = await withLegacySkill('---\nname: agentsync\n---\nold skill\n');

      const result = await t.cli('init', '--yes', '--json');

      expect(result.code).toBe(0);
      expect(existsSync(t.path('.claude/skills/agentsync'))).toBe(false);
      expect(result.json()).toMatchObject({ legacySkill: { removed: ['~/.claude/skills/agentsync/SKILL.md'], kept: [] } });
      expect(JSON.parse(readFileSync(configFile(t), 'utf8')).skills[file]).toBeUndefined();
    });

    it('keeps a legacy agentsync skill the person changed, with a warning', async () => {
      const { t, file } = await withLegacySkill('old skill\nMy addition.\n', 'old skill\n');

      const result = await t.cli('init', '--yes', '--json');

      expect(result.code).toBe(0);
      expect(readFileSync(file, 'utf8')).toContain('My addition.');
      expect(result.json()).toMatchObject({ legacySkill: { removed: [], kept: ['~/.claude/skills/agentsync/SKILL.md'] } });
      expect(result.stderr).toContain('Kept the old agentsync skill at ~/.claude/skills/agentsync/SKILL.md');
    });
  });
});
