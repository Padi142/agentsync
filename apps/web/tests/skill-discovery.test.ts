import { describe, expect, it } from 'vitest';
import { frontmatterName, skillFolders } from '../src/skills/discovery';
import { UpstreamError } from '../src/skills/github';
import type { GitTreeItem } from '../src/skills/hash';

/** GitHub's recursive listing of a repository with these files. */
function treeOf(files: string[]): GitTreeItem[] {
  const dirs = new Set(files.flatMap((file) => file.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/'))));
  return [
    ...[...dirs].map((path) => ({ path, mode: '040000', type: 'tree' as const, sha: '' })),
    ...files.map((path) => ({ path, mode: '100644', type: 'blob' as const, sha: '' })),
  ];
}

/** The folders found among `skills` (folders with a SKILL.md) in a repository that also has `files`. */
const foldersOf = async (skills: string[], files: Record<string, unknown> = {}) =>
  (await skillFolders(
    treeOf([...skills.map((folder) => `${folder}/SKILL.md`), ...Object.keys(files)]),
    async (path) => JSON.stringify(files[path]),
  )).folders;

describe('skillFolders', () => {
  it('searches the agent directories `skills` 1.9.0 knows', async () => {
    const skills = ['.devin/skills/a', '.qwen/skills/b', 'agent/skills/c', 'data/skills/group/d'];
    expect(await foldersOf([...skills, 'elsewhere/deep/e'])).toEqual(skills);
  });

  it('searches the directories skills.sh.json lists three levels deep, ignoring paths outside the repository', async () => {
    const config = { 'skills.sh.json': { paths: ['./packs/', '../up', '/abs', 'bare', './', 5, null] } };
    expect(await foldersOf(['skills/a', 'packs/x/y/b', 'bare/one/c'], config)).toEqual(['skills/a', 'packs/x/y/b']);
  });

  it('leaves out copies installed from elsewhere, and still looks deeper when nothing else is left', async () => {
    const lock = { 'skills-lock.json': { version: 2, skills: { 'My Skill': {} } } };
    expect(await foldersOf(['.claude/skills/my_skill', 'packages/kit/my-skill'], lock)).toEqual(['packages/kit/my-skill']);
    // A lock `skills` can't read hides nothing.
    expect(await foldersOf(['.claude/skills/my_skill'], { 'skills-lock.json': { version: 9, skills: { 'my-skill': {} } } })).toEqual(['.claude/skills/my_skill']);
  });

  it('skips marketplace entries that aren’t plugins', async () => {
    const marketplace = (extra: object) => ({ '.claude-plugin/marketplace.json': { plugins: [null, 'x', { source: './kit' }], ...extra } });
    expect(await foldersOf(['kit/skills/a'], marketplace({}))).toEqual(['kit/skills/a']);
    expect(await foldersOf(['skills/b', 'kit/skills/a'], marketplace({ metadata: { pluginRoot: '../out' } }))).toEqual(['skills/b']);
  });

  it('fails when a manifest can’t be read, but not when it isn’t JSON', async () => {
    const tree = treeOf(['skills/a/SKILL.md', '.claude-plugin/plugin.json']);
    await expect(skillFolders(tree, async () => { throw new UpstreamError('down'); })).rejects.toThrow(UpstreamError);
    expect((await skillFolders(tree, async () => '{')).folders).toEqual(['skills/a']);
  });

  it.each(['tree', 'commit'] as const)('doesn’t take a root %s named SKILL.md for a root skill', async (type) => {
    const tree = [...treeOf(['skills/a/SKILL.md']), { path: 'SKILL.md', mode: '', type, sha: '' }];
    expect((await skillFolders(tree, async () => null)).folders).toEqual(['skills/a']);
  });
});

describe('frontmatterName', () => {
  it('is null when the name or description is blank', () => {
    const text = (name: string, description: string) => `---\nname: "${name}"\ndescription: "${description}"\n---\n`;
    expect(frontmatterName(text(' demo ', 'Does it.'))).toBe('demo');
    expect(frontmatterName(text('  ', 'Does it.'))).toBeNull();
    expect(frontmatterName(text('demo', '  '))).toBeNull();
  });
});
