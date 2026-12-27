import { parse } from 'yaml';
import type { GitTreeItem } from './hash';

// Ported from `skills` 1.9.0 (`discoverSkills` in dist/_chunks/remove.mjs) so the server pins the folder
// that `skills add <repo> --skill <name>` installs. Bump with the `skills` version.

/** Agent skill directories inside a repository (`AGENT_PROJECT_SKILL_DIRS` in `skills`), searched like `skills/`. */
const AGENT_PROJECT_SKILL_DIRS = [
  '.adal/skills', '.agents/skills', '.aider-desk/skills', '.augment/skills', '.autohand/skills', '.bob/skills',
  '.claude/skills', '.cline/skills', '.codeartsdoer/skills', '.codebuddy/skills', '.codemaker/skills',
  '.codestudio/skills', '.codex/skills', '.commandcode/skills', '.continue/skills', '.cortex/skills', '.crush/skills',
  '.devin/skills', '.factory/skills', '.forge/skills', '.github/skills', '.goose/skills', '.grok/skills',
  '.hermes/skills', '.iflow/skills', '.inferencesh/skills', '.jazz/skills', '.junie/skills', '.kilo/skills',
  '.kilocode/skills', '.kimchi/skills', '.kiro/skills', '.kode/skills', '.lingma/skills', '.mcpjam/skills',
  '.minimax/skills', '.moxby/skills', '.mux/skills', '.neovate/skills', '.ona/skills', '.opencode/skills',
  '.openhands/skills', '.pi/skills', '.pochi/skills', '.posit/assistant/skills', '.qoder/skills', '.qwen/skills',
  '.reasonix/skills', '.roo/skills', '.rovodev/skills', '.tabnine/agent/skills', '.terramind/skills',
  '.tinycloud/skills', '.trae/skills', '.vibe/skills', '.windsurf/skills', '.zcode/skills', '.zencoder/skills',
  'agent/skills', 'data/skills',
];
const CONTAINERS = ['skills', 'skills/.curated', 'skills/.experimental', 'skills/.system', ...AGENT_PROJECT_SKILL_DIRS];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '__pycache__']);

const parent = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const base = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** `./a/../b` → `b`, or `null` if it climbs out of the repository or isn't `./`-relative. */
function relativePath(from: string, path: unknown): string | null {
  if (typeof path !== 'string' || !path.startsWith('./')) return null;
  const parts: string[] = from ? from.split('/') : [];
  for (const part of path.split('/')) {
    if (part === '.' || part === '') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}

/** `skills`' own form of a name, for comparing names with its lock. */
const normalizeName = (name: string) => name.toLowerCase().replace(/[\s_]+/g, '-');

/** Reads and parses a JSON file at the repository's root, or `null` if it's missing or not an object. */
type ReadJson = (path: string) => Promise<Record<string, unknown> | null>;

/** The extra directories `.claude-plugin/marketplace.json` and `plugin.json` declare, searched one level deep. */
async function pluginDirs(json: ReadJson): Promise<string[]> {
  const dirs: string[] = [];
  const add = (pluginBase: string | null, skills: unknown) => {
    if (pluginBase === null) return;
    if (Array.isArray(skills)) {
      for (const skill of skills) {
        const path = relativePath(pluginBase, skill);
        if (path !== null) dirs.push(parent(path));
      }
    }
    dirs.push(pluginBase ? `${pluginBase}/skills` : 'skills');
  };
  const marketplace = await json('.claude-plugin/marketplace.json');
  const root = (marketplace?.metadata as { pluginRoot?: unknown } | null | undefined)?.pluginRoot;
  const pluginRoot = root === undefined ? '' : relativePath('', root);
  if (pluginRoot !== null && Array.isArray(marketplace?.plugins)) {
    for (const plugin of marketplace.plugins as unknown[]) {
      if (typeof plugin !== 'object' || plugin === null) continue;
      const { source, skills } = plugin as { source?: unknown; skills?: unknown };
      add(source === undefined ? pluginRoot : relativePath(pluginRoot, source), skills);
    }
  }
  const manifest = await json('.claude-plugin/plugin.json');
  if (manifest) add('', manifest.skills);
  return dirs;
}

/** The directories `skills.sh.json` lists in `paths`, searched like `skills/`. */
async function configuredDirs(json: ReadJson): Promise<string[]> {
  const paths = (await json('skills.sh.json'))?.paths;
  if (!Array.isArray(paths)) return [];
  return paths.flatMap((path: unknown) => {
    const dir = typeof path === 'string' && !path.includes('\\') ? relativePath('', path) : null;
    return dir ? [dir] : [];
  });
}

/** The names in `skills-lock.json`: skills the repository installed from elsewhere, for its own agents. */
async function lockedNames(json: ReadJson): Promise<Set<string>> {
  const lock = await json('skills-lock.json');
  if (!lock || (lock.version !== 1 && lock.version !== 2) || typeof lock.skills !== 'object' || lock.skills === null) return new Set();
  return new Set(Object.keys(lock.skills).map(normalizeName));
}

export interface SkillFolders {
  /** The folders that may hold a skill, in the order `skills` walks them. */
  folders: string[];
  /**
   * Whether the skill `name` in `folder` is a copy the repository installed from elsewhere, which `skills`
   * doesn't offer. `folders` already leaves out those its folder name gives away.
   */
  isInstalledCopy: (folder: string, name: string) => boolean;
}

/**
 * The folders `skills` would consider, in the order it walks them: a root `SKILL.md` alone; else the
 * children of the root, the containers (three levels deep) and plugin directories, where a folder with a
 * `SKILL.md` shadows anything inside it; else every folder with a `SKILL.md` up to five levels deep.
 */
export async function skillFolders(tree: GitTreeItem[], read: (path: string) => Promise<string | null>): Promise<SkillFolders> {
  const withSkill = new Set(tree.filter((item) => item.type === 'blob' && base(item.path) === 'SKILL.md').map((item) => parent(item.path)));
  // `skills` never takes a root skill for an installed copy.
  if (withSkill.has('')) return { folders: [''], isInstalledCopy: () => false };

  const files = new Set(tree.filter((item) => item.type === 'blob').map((item) => item.path));
  const json: ReadJson = async (path) => {
    // A failed read must fail the search: without this file it would find other folders.
    const text = files.has(path) ? await read(path) : null;
    if (text === null) return null;
    try {
      const value: unknown = JSON.parse(text);
      return typeof value === 'object' ? value as Record<string, unknown> | null : null;
    } catch {
      return null;
    }
  };
  const [configured, plugins, locked] = await Promise.all([configuredDirs(json), pluginDirs(json), lockedNames(json)]);
  const isInstalledCopy = (folder: string, name: string) =>
    (locked.has(normalizeName(name)) || locked.has(normalizeName(base(folder))))
    && AGENT_PROJECT_SKILL_DIRS.some((dir) => folder === dir || folder.startsWith(`${dir}/`));

  const children = new Map<string, string[]>();
  for (const item of tree) {
    if (item.type !== 'tree') continue;
    const list = children.get(parent(item.path)) ?? [];
    list.push(item.path);
    children.set(parent(item.path), list);
  }
  for (const list of children.values()) list.sort();

  const found = new Set<string>();
  const walk = (dir: string, maxDepth: number, depth = 1) => {
    for (const child of children.get(dir) ?? []) {
      if (withSkill.has(child)) {
        if (!isInstalledCopy(child, base(child))) found.add(child);
        continue;
      }
      if (depth < maxDepth && !SKIP_DIRS.has(base(child))) walk(child, maxDepth, depth + 1);
    }
  };
  walk('', 1);
  for (const container of [...CONTAINERS, ...configured]) walk(container, 3);
  for (const dir of plugins) walk(dir, 1);
  if (found.size) return { folders: [...found], isInstalledCopy };
  const folders = [...withSkill]
    .filter((dir) => dir.split('/').length <= 5 && !dir.split('/').some((part) => SKIP_DIRS.has(part)) && !isInstalledCopy(dir, base(dir)))
    .sort();
  return { folders, isInstalledCopy };
}

/** The frontmatter `name` of a SKILL.md, as `skills` reads it, or `null`. */
export function frontmatterName(text: string): string | null {
  const match = text.match(/^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return null;
  try {
    const data = parse(match[1]!) as { name?: unknown; description?: unknown } | null;
    if (typeof data?.name !== 'string' || typeof data.description !== 'string' || !data.description.trim()) return null;
    return data.name.replace(/[\r\n]+/g, ' ').trim() || null;
  } catch {
    return null;
  }
}
