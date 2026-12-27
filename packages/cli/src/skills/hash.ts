import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { SKILL_COPY_EXCLUDES } from '@agentsync/contract';

const excludedNames = new Set<string>(SKILL_COPY_EXCLUDES.names);
const excludedDirs = new Set<string>(SKILL_COPY_EXCLUDES.dirs);

interface Entry {
  mode: '100644' | '100755' | '120000' | '40000';
  name: string;
  sha: Buffer;
}

/** A folder's tree hash with every file as `100644` (`portable`), and with the exec bits on disk (`exact`). */
interface TreeHashes {
  portable: Buffer;
  exact: Buffer;
}

const gitObject = (type: 'blob' | 'tree', body: Buffer) => createHash('sha1').update(`${type} ${body.length}\0`).update(body).digest();
/** Git sorts tree entries by name bytes, comparing a directory as if its name ended in "/". */
const sortKey = (entry: Entry) => Buffer.from(entry.mode === '40000' ? `${entry.name}/` : entry.name);

/** Hashing ran past its deadline (the hook's). */
export class HashTimeout extends Error {}

/** Git's tree object for `entries`, hashed. */
function hashEntries(entries: Entry[]): Buffer {
  entries.sort((a, b) => Buffer.compare(sortKey(a), sortKey(b)));
  return gitObject('tree', Buffer.concat(entries.flatMap((entry) => [Buffer.from(`${entry.mode} ${entry.name}\0`), entry.sha])));
}

async function treeHashes(dir: string, deadline?: number): Promise<TreeHashes | null> {
  const portable: Entry[] = [];
  const exact: Entry[] = [];
  for (const name of await readdir(dir)) {
    if (deadline !== undefined && Date.now() > deadline) throw new HashTimeout();
    // `skills` leaves these out whatever they are, so they never count as a change.
    if (excludedNames.has(name)) continue;
    const path = join(dir, name);
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      if (excludedDirs.has(name)) continue;
      const child = await treeHashes(path, deadline);
      if (!child) continue; // git has no empty trees
      portable.push({ mode: '40000', name, sha: child.portable });
      exact.push({ mode: '40000', name, sha: child.exact });
    } else if (stat.isSymbolicLink()) {
      const link: Entry = { mode: '120000', name, sha: gitObject('blob', Buffer.from(await readlink(path))) };
      portable.push(link);
      exact.push(link);
    } else if (stat.isFile()) {
      const sha = gitObject('blob', await readFile(path));
      portable.push({ mode: '100644', name, sha });
      exact.push({ mode: stat.mode & 0o100 ? '100755' : '100644', name, sha });
    }
  }
  return portable.length ? { portable: hashEntries(portable), exact: hashEntries(exact) } : null;
}

/**
 * The git tree hash of a skill folder on disk, leaving out what `skills` never copies
 * (`SKILL_COPY_EXCLUDES`) and counting every file as `100644`, because Windows has no exec bit: the
 * server computes the same from GitHub, so a folder that still holds its Pin hashes to the Pin's
 * `installedHash`. Pins made before that included the exec bits: `pins` are the hashes this folder is
 * compared to, the first that matches either way is returned.
 * `null` for an empty folder. Past `deadline` it throws `HashTimeout`.
 */
export async function folderHash(dir: string, deadline?: number, pins: readonly string[] = []): Promise<string | null> {
  const hashes = await treeHashes(dir, deadline);
  if (!hashes) return null;
  const portable = hashes.portable.toString('hex');
  const exact = hashes.exact.toString('hex');
  return pins.find((pin) => pin === portable || pin === exact) ?? portable;
}
