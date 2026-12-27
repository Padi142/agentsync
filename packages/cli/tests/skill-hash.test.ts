import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { folderHash } from '../src/skills/hash.js';

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();

function folder(files: Record<string, string>, exec: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'agentsync-folder-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  for (const path of exec) chmodSync(join(dir, path), 0o755);
  return dir;
}

describe('folderHash', () => {
  it('equals git’s tree hash of the folder, symlinks and git’s sort order included', async () => {
    const dir = folder({ 'SKILL.md': 'x', 'ref/a.md': 'a', 'ref-b.md': 'b', 'ü.md': 'u' });
    symlinkSync('SKILL.md', join(dir, 'link.md'));
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    expect(await folderHash(dir)).toBe(git(dir, 'write-tree'));
  });

  it('is the same with and without exec bits, which Windows does not keep', async () => {
    const files = { 'SKILL.md': 'x', 'bin/run.sh': '#!/bin/sh\n' };
    expect(await folderHash(folder(files, ['bin/run.sh']))).toBe(await folderHash(folder(files)));
  });

  it('still matches a Pin whose hash counted the exec bits', async () => {
    const dir = folder({ 'SKILL.md': 'x', 'bin/run.sh': '#!/bin/sh\n' }, ['bin/run.sh']);
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    const older = git(dir, 'write-tree');
    expect(await folderHash(dir)).not.toBe(older);
    expect(await folderHash(dir, undefined, [older])).toBe(older);
    writeFileSync(join(dir, 'SKILL.md'), 'edited');
    expect(await folderHash(dir, undefined, [older])).not.toBe(older);
  });

  it('leaves out what `skills` never copies, and what running a skill’s scripts writes', async () => {
    const dir = folder({ 'SKILL.md': 'x', 'sub/keep.md': 'k' });
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    const clean = git(dir, 'write-tree');
    writeFileSync(join(dir, 'metadata.json'), '{}');
    mkdirSync(join(dir, 'sub', 'metadata.json'));
    writeFileSync(join(dir, 'sub', 'metadata.json', 'inside.md'), 'skipped with its directory');
    mkdirSync(join(dir, 'sub', '__pycache__'));
    writeFileSync(join(dir, 'sub', '__pycache__', 'x.pyc'), 'compiled');
    expect(await folderHash(dir)).toBe(clean);
  });

  it('changes when a file is edited', async () => {
    const dir = folder({ 'SKILL.md': 'x' });
    const before = await folderHash(dir);
    writeFileSync(join(dir, 'SKILL.md'), 'y');
    expect(await folderHash(dir)).not.toBe(before);
  });
});
