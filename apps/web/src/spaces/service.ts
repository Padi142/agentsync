import {
  SPACE_LIMITS, SPACE_PUBLIC_ROUTES, SPACE_WRITER_ROUTES, spaceDeleteAt, spaceExpiresAt, spaceStatus,
  type CreatedSpace, type PublicSpace, type Space, type SpaceDetail, type SpaceErrorCode, type SpaceEvent,
  type SpaceExpiry, type SpaceFile, type SpaceUploadComplete, type SpaceUploadPart, type SpaceUploadStart,
} from '@agentsync/contract';
import { getAppOrigin } from '../auth';
import {
  countSpaceFiles, createSpace, deleteSpaceFile, deleteSpaceRow, findSpacePathConflict, getSpaceFile, getUserSpace,
  listSpaceFiles, listUserSpaces, newShareToken, purgeCutoff, putSpaceFile, spacesToPurge, updateSpaceRow, userUsedBytes,
  type SpaceFileRow, type SpaceRow,
} from '../db/spaces';
import { sha256Hex } from '../db/machines';
import type { Env } from '../env';
import { contentTypeFor } from './content-type';
import type { SpaceHub } from './hub';
import { hubStateOf } from './hub-protocol';
import { spaceDigest } from './digest';
import { BodyTooLarge, deleteObjectsByPrefix, newObjectKey, objectSha256, readLimited } from './storage';
import { zipStream } from './zip';

/** A Spaces failure with its contract code; the HTTP routes answer it as `{ error: { code, message } }`. */
export class SpaceError extends Error {
  constructor(readonly code: SpaceErrorCode, message: string) {
    super(message);
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Spaces one user may have at once, whatever their size. */
const MAX_SPACES_PER_USER = 200;
/** Text files read for the digest are cut at this size. */
const DIGEST_READ_MAX_BYTES = 256 * 1024;

const toFile = (row: SpaceFileRow): SpaceFile => ({
  path: row.path, size: row.size, contentType: row.contentType, sha256: row.sha256, updatedAt: row.updatedAt,
});

/** Changes the owner (all of them) or a writer (no `private`) can make to a Space's settings. */
export interface SpaceChanges {
  title?: string | undefined;
  summary?: string | null | undefined;
  expires?: SpaceExpiry | undefined;
  private?: boolean | undefined;
}

/** A file held in memory, to be written to a Space. */
export interface NewSpaceFile {
  path: string;
  bytes: Uint8Array<ArrayBuffer>;
  contentType: string | null;
}

/**
 * Everything Spaces do, for the oRPC procedures (`spaces.*`), the writer routes and the public
 * `/s/*` routes. Callers check who may act on a Space; this keeps D1, R2 and the `SpaceHub` in step.
 */
export function spacesService(env: Env) {
  const origin = getAppOrigin(env);

  function meta(row: SpaceRow, now = new Date()): Omit<PublicSpace, 'files'> {
    return {
      id: row.id,
      title: row.title,
      summary: row.summary,
      status: spaceStatus(row, now),
      expiresAt: row.expiresAt,
      shareUrl: `${origin}${SPACE_PUBLIC_ROUTES.space(row.shareToken)}`,
      totalBytes: row.totalBytes,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
  const dashboard = (row: SpaceRow, fileCount: number): Space => ({ ...meta(row), deleteAt: spaceDeleteAt(row), fileCount });

  /**
   * Ask the Space's `SpaceHub` to tell its viewers about a change. Best effort: a Durable Object hiccup
   * is logged, never fails the write.
   */
  async function hub(spaceId: string, work: (stub: DurableObjectStub<SpaceHub>) => Promise<unknown>) {
    try {
      await work(env.SPACE_HUB.get(env.SPACE_HUB.idFromName(spaceId)));
    } catch (error) {
      console.error(`[spaces] SpaceHub of ${spaceId} failed:`, error);
    }
  }
  /**
   * Send `event` to the viewers of an active Space (a private or expired one had them closed), with the
   * Space's state as `row` has it, so a hub that missed a rotation or an expiry change catches up.
   */
  const broadcast = (row: SpaceRow, event: SpaceEvent) =>
    spaceStatus(row) === 'active' ? hub(row.id, (stub) => stub.broadcast(event, hubStateOf(row))) : Promise.resolve();

  /**
   * Delete an R2 object no row points at any more. A failure only leaves an orphan under the Space's
   * prefix (swept when the Space goes), so it is logged rather than failing the request.
   */
  async function discard(r2Key: string) {
    try {
      await env.SPACES_BUCKET.delete(r2Key);
    } catch (error) {
      console.error(`[spaces] could not delete ${r2Key}:`, error);
    }
  }

  /**
   * Delete the Space's rows, then sweep its R2 prefix. Rows go first, so an upload still in flight
   * fails its D1 batch and deletes its own new object; anything it wrote before that, the sweep gets.
   * `expiredBefore` deletes only a Space still due for purging (see `deleteSpaceRow`).
   */
  async function destroy(spaceId: string, options: { expiredBefore?: Date } = {}) {
    if (!await deleteSpaceRow(env, spaceId, options)) return false;
    await deleteObjectsByPrefix(env, `${spaceId}/`);
    // Final, so it outranks every version: `updatedAt` can run ahead of the clock.
    await hub(spaceId, (stub) => stub.close('deleted', Number.MAX_SAFE_INTEGER));
    return true;
  }

  const mb = (bytes: number) => `${bytes / 1024 / 1024} MB`;

  /**
   * How many bytes the file at `path` may take by the Space's and the user's limits, counting the size
   * of the version it replaces. Throws if `path` conflicts with a folder of files (or a file is in the way
   * of its folder), or if a new file would pass the Space's file count.
   */
  async function roomFor(row: SpaceRow, path: string) {
    const [existing, used, fileCount, conflictPath] = await Promise.all([
      getSpaceFile(env, row.id, path),
      userUsedBytes(env, row.userId),
      countSpaceFiles(env, row.id),
      findSpacePathConflict(env, row.id, path),
    ]);
    if (conflictPath) {
      throw new SpaceError('INVALID_PATH', `Path "${path}" conflicts with existing file "${conflictPath}" in this Space.`);
    }
    if (!existing && fileCount >= SPACE_LIMITS.maxFiles) {
      throw new SpaceError('SPACE_FULL', `A Space may hold at most ${SPACE_LIMITS.maxFiles} files.`);
    }
    const oldSize = existing?.size ?? 0;
    return { space: SPACE_LIMITS.spaceBytes - (row.totalBytes - oldSize), user: SPACE_LIMITS.userBytes - (used - oldSize) };
  }

  /** The error for a file of `size` bytes that `room` has no space for, or `null`. `room.file` is the upload's own cap. */
  function limitError(size: number, room: { file: number; space: number; user: number }) {
    if (size > room.file) {
      return new SpaceError('FILE_TOO_LARGE', room.file < SPACE_LIMITS.fileBytes
        ? `A file over ${mb(room.file)} must be sent as a multipart upload (POST ${SPACE_WRITER_ROUTES.uploads('<id>')}).`
        : `A file may be at most ${mb(SPACE_LIMITS.fileBytes)}.`);
    }
    if (size > room.space) return new SpaceError('SPACE_FULL', `A Space may hold at most ${mb(SPACE_LIMITS.spaceBytes)}.`);
    if (size > room.user) return new SpaceError('QUOTA_EXCEEDED', `Your Spaces may hold at most ${mb(SPACE_LIMITS.userBytes)}.`);
    return null;
  }

  /** Write `bytes` to R2 as the new version of `path`, then `record` it. `sha256`, if given, must match them. */
  async function store(row: SpaceRow, path: string, bytes: Uint8Array<ArrayBuffer>, declaredType: string | null, declaredSha: string | null) {
    const sha256 = await sha256Hex(bytes);
    if (declaredSha !== null && declaredSha.toLowerCase() !== sha256) {
      throw new SpaceError('INVALID_REQUEST', 'X-Content-SHA256 does not match the uploaded bytes.');
    }
    const contentType = contentTypeFor(path, declaredType);
    const r2Key = newObjectKey(row.id);
    await env.SPACES_BUCKET.put(r2Key, bytes, { sha256, httpMetadata: { contentType } });
    return record(row, path, { size: bytes.byteLength, contentType, sha256, r2Key });
  }

  /**
   * Point `path` at the R2 object `file.r2Key`, already written, replacing any older version, and tell the
   * viewers. D1 checks the limits once more; if it refuses (another upload took the room meanwhile, or the
   * Space is gone), the object is deleted and the error says which limit the file hits now. The old
   * version's object is deleted only after, so a failure never leaves a file without its bytes.
   */
  async function record(row: SpaceRow, path: string, file: Omit<SpaceFileRow, 'spaceId' | 'path' | 'updatedAt'>): Promise<SpaceFile> {
    let stored: Awaited<ReturnType<typeof putSpaceFile>>;
    try {
      stored = await putSpaceFile(env, row.userId, { spaceId: row.id, path, ...file });
    } catch (error) {
      await discard(file.r2Key);
      throw error;
    }
    if (!stored.ok) {
      await discard(file.r2Key);
      if (stored.reason === 'path_conflict') {
        throw new SpaceError('INVALID_PATH', `Path "${path}" conflicts with existing file "${stored.conflictPath}" in this Space.`);
      }
      const fresh = await getUserSpace(env, row.userId, row.id);
      if (!fresh) throw new SpaceError('NOT_FOUND', 'No such Space.');
      throw limitError(file.size, { file: SPACE_LIMITS.fileBytes, ...await roomFor(fresh, path) })
        ?? new SpaceError('QUOTA_EXCEEDED', 'A storage limit was reached.');
    }
    if (stored.replacedKey) await discard(stored.replacedKey);
    const { r2Key: _, ...rest } = file;
    const saved: SpaceFile = { path, ...rest, updatedAt: stored.updatedAt };
    await broadcast(row, { type: 'file', file: saved });
    return saved;
  }

  /**
   * The R2 multipart upload `uploadId` names: `<object id>.<R2 upload id>`, the object always under this
   * Space's prefix, so an id can't reach another Space's uploads. R2 itself checks the upload exists.
   */
  function multipart(row: SpaceRow, uploadId: string) {
    const match = uploadId.match(/^([0-9a-f-]{36})\.(.+)$/);
    if (!match) throw new SpaceError('NOT_FOUND', 'No such upload.');
    return env.SPACES_BUCKET.resumeMultipartUpload(`${row.id}/${match[1]}`, match[2]);
  }

  /**
   * An R2 multipart call, with an upload R2 doesn't know (completed, aborted or expired) as `NOT_FOUND`.
   * With `rejected`, R2's other refusals (a wrong ETag, a part too small) are `INVALID_REQUEST`.
   */
  async function r2Upload<T>(work: () => Promise<T>, rejected?: string): Promise<T> {
    try {
      return await work();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('(10024)')) throw new SpaceError('NOT_FOUND', 'No such upload: it was completed, aborted or has expired.');
      if (rejected && /\(\d{5}\)/.test(message)) throw new SpaceError('INVALID_REQUEST', `${rejected}: ${message}`);
      throw error;
    }
  }

  return {
    /**
     * Fail if `files` can't all go into a new Space of the user: two of them conflict (`a` and `a/b`), or they
     * pass a size limit. For checking before `create`, whose Write Token a later failure would lose.
     */
    async checkNewFiles(userId: string, files: readonly NewSpaceFile[]) {
      const paths = new Set(files.map((file) => file.path));
      for (const { path } of files) {
        for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) {
          const parent = path.slice(0, slash);
          if (paths.has(parent)) throw new SpaceError('INVALID_PATH', `${path}: Path "${path}" conflicts with file "${parent}" in the same request.`);
        }
      }
      let space: number = SPACE_LIMITS.spaceBytes;
      let user = SPACE_LIMITS.userBytes - await userUsedBytes(env, userId);
      for (const { path, bytes } of files) {
        const error = limitError(bytes.byteLength, { file: SPACE_LIMITS.partBytes, space, user });
        if (error) throw new SpaceError(error.code, `${path}: ${error.message}`);
        space -= bytes.byteLength;
        user -= bytes.byteLength;
      }
    },

    async create(userId: string, input: { title: string; summary?: string | undefined; expires?: SpaceExpiry | undefined }): Promise<CreatedSpace> {
      if (await userUsedBytes(env, userId) >= SPACE_LIMITS.userBytes) {
        throw new SpaceError('QUOTA_EXCEEDED', 'Your Spaces use all your storage. Delete some first.');
      }
      const created = await createSpace(env, {
        userId,
        title: input.title,
        summary: input.summary || null,
        expiresAt: spaceExpiresAt(input.expires ?? `${SPACE_LIMITS.defaultDays}d`),
        maxSpaces: MAX_SPACES_PER_USER,
      });
      if (!created) throw new SpaceError('QUOTA_EXCEEDED', `You can have at most ${MAX_SPACES_PER_USER} Spaces. Delete some first.`);
      return { space: { ...meta(created.row), files: [] }, writeToken: created.writeToken };
    },

    async list(userId: string) {
      const [rows, usedBytes] = await Promise.all([listUserSpaces(env, userId), userUsedBytes(env, userId)]);
      return { spaces: rows.map(({ row, fileCount }) => dashboard(row, fileCount)), usedBytes, limitBytes: SPACE_LIMITS.userBytes };
    },

    async publicSpace(row: SpaceRow): Promise<PublicSpace> {
      return { ...meta(row), files: (await listSpaceFiles(env, row.id)).map(toFile) };
    },

    async detail(row: SpaceRow): Promise<SpaceDetail> {
      const files = (await listSpaceFiles(env, row.id)).map(toFile);
      return { ...dashboard(row, files.length), files };
    },

    async dashboard(row: SpaceRow) {
      return dashboard(row, await countSpaceFiles(env, row.id));
    },

    /**
     * Apply `changes`. Any `expires` revives an expired Space at the same Share Link. `private: false`
     * on a Space that has expired meanwhile gives it the default expiry, so it doesn't stay dark.
     */
    async update(row: SpaceRow, changes: SpaceChanges): Promise<SpaceRow> {
      const now = new Date();
      const lapsed = changes.private === false && row.expiresAt !== null && row.expiresAt <= now;
      // Left out unless it changes, so a rename can't undo an extension made meanwhile.
      const expiresAt = changes.expires !== undefined ? spaceExpiresAt(changes.expires, now)
        : lapsed ? new Date(now.getTime() + SPACE_LIMITS.defaultDays * DAY_MS) : undefined;
      const updated = await updateSpaceRow(env, row.id, {
        title: changes.title,
        summary: changes.summary === undefined ? undefined : changes.summary || null,
        expiresAt,
        isPrivate: changes.private,
      });
      if (!updated) throw new SpaceError('NOT_FOUND', 'No such Space.');
      // The state sent with the `space` event also moves the hub's expiry alarm.
      if (updated.isPrivate) await hub(row.id, (stub) => stub.close('private', updated.updatedAt.getTime()));
      else await broadcast(updated, { type: 'space', space: meta(updated, now) });
      return updated;
    },

    /** Replace the Share Link. The old one stops working and its viewers are disconnected. */
    async rotateLink(row: SpaceRow) {
      const updated = await updateSpaceRow(env, row.id, { shareToken: newShareToken() });
      if (!updated) throw new SpaceError('NOT_FOUND', 'No such Space.');
      // A private Space's hub stays closed; it learns the new link when the Space is made public.
      if (!updated.isPrivate) await hub(row.id, (stub) => stub.sync(hubStateOf(updated)));
      return updated;
    },

    async remove(row: SpaceRow) {
      if (!await destroy(row.id)) throw new SpaceError('NOT_FOUND', 'No such Space.');
    },

    /**
     * Store `body` (at most `SPACE_LIMITS.partBytes`; larger files use `startUpload`) as the file at
     * `path`, replacing any older version. Checks the limits from `Content-Length` before reading and
     * while reading; `record` checks them once more in D1. `sha256` (if given) must match.
     */
    async putFile(
      row: SpaceRow,
      path: string,
      upload: { body: ReadableStream<Uint8Array> | null; contentType: string | null; contentLength: number | null; sha256: string | null },
    ): Promise<SpaceFile> {
      const room = { file: SPACE_LIMITS.partBytes, ...await roomFor(row, path) };
      if (upload.contentLength !== null) {
        const error = limitError(upload.contentLength, room);
        if (error) throw error;
      }
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        bytes = await readLimited(upload.body, Math.min(room.file, room.space, room.user), upload.contentLength);
      } catch (error) {
        if (error instanceof BodyTooLarge) throw limitError(error.size, room);
        throw error;
      }
      return store(row, path, bytes, upload.contentType, upload.sha256);
    },

    /**
     * Write files already in memory (from a JSON body) to `space`, one after another, each checked against
     * the limits like `putFile`. A failure names its file; the files before it stay written.
     */
    async putFiles(space: SpaceRow, files: readonly NewSpaceFile[]) {
      const written: SpaceFile[] = [];
      let row = space;
      for (const { path, bytes, contentType } of files) {
        try {
          // Read again after each write, so room a replaced file freed (or another upload took) counts.
          if (written.length) row = (await getUserSpace(env, row.userId, row.id)) ?? row;
          const error = limitError(bytes.byteLength, { file: SPACE_LIMITS.partBytes, ...await roomFor(row, path) });
          if (error) throw error;
          written.push(await store(row, path, bytes, contentType, null));
        } catch (error) {
          if (!(error instanceof SpaceError)) throw error;
          const done = written.length ? ` ${written.map((file) => file.path).join(', ')} ${written.length === 1 ? 'was' : 'were'} written.` : '';
          throw new SpaceError(error.code, `${path}: ${error.message}${done}`);
        }
      }
      return written;
    },

    /**
     * Start a multipart upload of a file of `size` bytes at `path`, failing now if it can't fit. Its R2
     * object is under the Space's prefix, but exists only once `completeUpload` joins the parts; an
     * unfinished upload is aborted by R2 after 7 days.
     */
    async startUpload(row: SpaceRow, { path, size, contentType }: SpaceUploadStart): Promise<{ uploadId: string }> {
      const error = limitError(size, { file: SPACE_LIMITS.fileBytes, ...await roomFor(row, path) });
      if (error) throw error;
      const key = newObjectKey(row.id);
      const upload = await env.SPACES_BUCKET.createMultipartUpload(key, {
        httpMetadata: { contentType: contentTypeFor(path, contentType) },
      });
      return { uploadId: `${key.slice(row.id.length + 1)}.${upload.uploadId}` };
    },

    /**
     * Store part `partNumber` of an upload, streamed straight to R2. `body` must come with its
     * `Content-Length`, at most `SPACE_LIMITS.partBytes`.
     */
    async uploadPart(
      row: SpaceRow,
      uploadId: string,
      partNumber: number,
      part: { body: ReadableStream<Uint8Array> | null; contentLength: number | null },
    ): Promise<SpaceUploadPart> {
      if (part.contentLength === null) throw new SpaceError('INVALID_REQUEST', 'A part needs its Content-Length.');
      if (part.contentLength > SPACE_LIMITS.partBytes) {
        throw new SpaceError('FILE_TOO_LARGE', `A part may be at most ${mb(SPACE_LIMITS.partBytes)}.`);
      }
      const upload = multipart(row, uploadId);
      const { etag } = await r2Upload(() => upload.uploadPart(partNumber, part.body ?? new Uint8Array()));
      return { partNumber, etag };
    },

    /**
     * Join an upload's parts into the file at `path`. The joined object is read back once, streamed, to
     * check its size against the limits and its SHA-256 against `sha256`; if either fails it is deleted.
     */
    async completeUpload(row: SpaceRow, uploadId: string, { path, sha256, parts }: SpaceUploadComplete): Promise<SpaceFile> {
      const room = { file: SPACE_LIMITS.fileBytes, ...await roomFor(row, path) };
      const upload = multipart(row, uploadId);
      const object = await r2Upload(() => upload.complete(parts), 'The parts can\'t be joined');
      try {
        const error = limitError(object.size, room);
        if (error) throw error;
        if (await objectSha256(env, object.key) !== sha256) {
          throw new SpaceError('INVALID_REQUEST', 'sha256 does not match the uploaded parts.');
        }
      } catch (error) {
        await discard(object.key);
        throw error;
      }
      const contentType = contentTypeFor(path, object.httpMetadata?.contentType);
      return record(row, path, { size: object.size, contentType, sha256, r2Key: object.key });
    },

    /** Abort an unfinished upload and drop its parts. One that is already gone is fine. */
    async abortUpload(row: SpaceRow, uploadId: string) {
      try {
        const upload = multipart(row, uploadId);
        await r2Upload(() => upload.abort());
      } catch (error) {
        if (!(error instanceof SpaceError && error.code === 'NOT_FOUND')) throw error;
      }
    },

    async deleteFile(row: SpaceRow, path: string) {
      const r2Key = await deleteSpaceFile(env, row.id, path);
      if (!r2Key) throw new SpaceError('NOT_FOUND', 'No such file.');
      await discard(r2Key);
      await broadcast(row, { type: 'fileDeleted', path });
    },

    /** The file's row and R2 object, or `null`. */
    async openFile(row: SpaceRow, path: string) {
      const file = await getSpaceFile(env, row.id, path);
      const object = file && await env.SPACES_BUCKET.get(file.r2Key);
      return file && object ? { file, object } : null;
    },

    async digest(row: SpaceRow) {
      const files = await listSpaceFiles(env, row.id);
      const keys = new Map(files.map((file) => [file.path, file.r2Key]));
      return spaceDigest({ ...meta(row), files: files.map(toFile) }, async (path) => {
        const object = await env.SPACES_BUCKET.get(keys.get(path)!, { range: { offset: 0, length: DIGEST_READ_MAX_BYTES } });
        return object ? object.text() : null;
      });
    },

    /** A store-mode ZIP of every file, streamed from R2 one file at a time. */
    async zip(row: SpaceRow) {
      const files = await listSpaceFiles(env, row.id);
      return zipStream(files.map((file) => ({ ...file, name: file.path, modified: file.updatedAt })), async (file) =>
        (await env.SPACES_BUCKET.get(file.r2Key))?.body ?? null);
    },

    /**
     * Purge up to `limit` Spaces whose grace period has ended. A Space revived or made private since it
     * was picked is kept; one that fails is logged and left for the next run. Returns how many went.
     */
    async purge(now: Date, limit: number) {
      let purged = 0;
      for (const { id } of await spacesToPurge(env, now, limit)) {
        try {
          if (await destroy(id, { expiredBefore: purgeCutoff(now) })) purged++;
        } catch (error) {
          console.error(`[spaces] could not purge ${id}:`, error);
        }
      }
      return purged;
    },
  };
}
