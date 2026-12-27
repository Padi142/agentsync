import {
  normalizeSpacePath, SPACE_ERROR_STATUS, SPACE_LIMITS, SPACE_MAX_PARTS, SPACE_WRITER_ROUTES, shareTokenSchema,
  spaceCreateWithFilesSchema, spaceFilesUploadSchema, spaceStatus, spaceUploadCompleteSchema, spaceUploadStartSchema,
  spaceWriterUpdateSchema, type SpaceJsonFile,
} from '@agentsync/contract';
import type { z } from 'zod';
import { Hono, type Context } from 'hono';
import { getSession } from '../auth';
import { authenticateAgentKey } from '../db/agent-keys';
import { authenticateMachine } from '../db/machines';
import { getSpaceByShareToken, getSpaceByWriteToken, getUserSpace, type SpaceRow } from '../db/spaces';
import type { Env } from '../env';
import { isInertType } from '../spaces/content-type';
import { acceptQuality } from '../spaces/routing';
import { HUB_STALE_STATUS, HUB_STATE_HEADER, hubStateOf } from '../spaces/hub-protocol';
import { SpaceError, spacesService, type NewSpaceFile } from '../spaces/service';
import { BodyTooLarge, readLimited } from '../spaces/storage';

type HonoEnv = { Bindings: Env };
type SpaceContext = Context<HonoEnv>;

/** Every raw file response: scripts in it can't run with the app's origin, even if opened directly. */
const RAW_CSP = "sandbox; default-src 'none'";

/**
 * The Spaces HTTP routes, beside oRPC because they stream raw bytes and plain HTTP clients use them:
 * - Account routes at `/api/spaces` (`SPACE_ACCOUNT_ROUTES`): list and create. An Agent Key (`ask_…`) or a
 *   Machine token (`as_…`) in the `Authorization` header.
 * - Writer routes under `/api/spaces/:id` (`SPACE_WRITER_ROUTES`). They read only the `Authorization`
 *   header: the Space's Write Token (`asw_…`), or an Agent Key or Machine token of the Space's owner, never a cookie.
 * - Public Share Link routes under `/s/:token` (`SPACE_PUBLIC_ROUTES`). They need no credentials and set none.
 * Failures answer `{ error: { code, message } }` with the status in `SPACE_ERROR_STATUS`.
 */
export const spacesApi = new Hono<HonoEnv>();

spacesApi.onError((error, c) => {
  if (!(error instanceof SpaceError)) throw error;
  return c.json({ error: { code: error.code, message: error.message } }, SPACE_ERROR_STATUS[error.code]);
});

/**
 * The normalized Space path in the URL after `prefix` (a pattern ending at the path), each segment
 * URI-decoded. Anything that isn't already a normalized path (`..`, `%2e%2e`, null bytes, a leading
 * `/`, backslashes, empty segments) is rejected rather than cleaned up.
 */
function pathIn(c: SpaceContext, prefix: RegExp): string {
  const raw = new URL(c.req.url).pathname.replace(prefix, '');
  let path: string;
  try {
    path = raw.split('/').map(decodeURIComponent).join('/');
  } catch {
    throw new SpaceError('INVALID_PATH', 'The path is not valid URI encoding.');
  }
  if (normalizeSpacePath(path) !== path) throw new SpaceError('INVALID_PATH', 'Not a valid Space path.');
  return path;
}

/** Who a request's `Authorization` header is: an account (Agent Key or Machine token) or one Space (Write Token). */
type Credential = { kind: 'account'; userId: string } | { kind: 'write'; row: SpaceRow };

const unauthorized = (message: string) => new SpaceError('UNAUTHORIZED', message);

/**
 * The request's credential, else `UNAUTHORIZED` saying exactly what is wrong with it, so an agent can tell a
 * missing header from a mistyped, revoked or wrong kind of key. `Bearer` may be left out. An unknown key and
 * a revoked one get the same answer, so the server never confirms which keys existed.
 */
async function credential(c: SpaceContext): Promise<Credential> {
  const header = c.req.header('Authorization')?.trim();
  if (!header) throw unauthorized('No key was sent. Send the Agent Key in the header `Authorization: Bearer ask_…`.');
  const token = header.match(/^(?:Bearer\s+)?(\S+)$/i)?.[1];
  if (!token) throw unauthorized('The Authorization header must be `Bearer <key>` and nothing else.');
  if (token.startsWith('asw_')) {
    const row = await getSpaceByWriteToken(c.env, token);
    if (!row) throw unauthorized('This Write Token is unknown: it was mistyped, or its Space was deleted.');
    return { kind: 'write', row };
  }
  if (token.startsWith('ask_')) {
    const key = await authenticateAgentKey(c.env, token);
    if (!key) throw unauthorized('This Agent Key is unknown or was revoked. Ask the account owner for a new one.');
    return { kind: 'account', userId: key.userId };
  }
  if (token.startsWith('as_')) {
    const machine = await authenticateMachine(c.env, token);
    if (!machine) throw unauthorized('This Machine token is unknown: the Machine was deleted. Run `agentsync init` again.');
    return { kind: 'account', userId: machine.userId };
  }
  throw unauthorized('That is not an AgentSync key. Agent Keys start with `ask_` (Write Tokens with `asw_`, Machine tokens with `as_`).');
}

/** The user an account route acts for: an Agent Key or Machine token, never a Write Token. */
async function account(c: SpaceContext): Promise<string> {
  const who = await credential(c);
  if (who.kind === 'write') {
    throw unauthorized('A Write Token reaches only its own Space. Creating and listing Spaces need an Agent Key (`ask_…`).');
  }
  return who.userId;
}

/**
 * The Space in the URL, if the request carries its Write Token, or an Agent Key or Machine token of its
 * owner. A valid key and an id outside its account is `NOT_FOUND`, the same for another account's Space
 * as for none. With `write`, it must not be expired: every mutation fails with `SPACE_EXPIRED` until the
 * owner revives it.
 */
async function writer(c: SpaceContext, { write }: { write: boolean }) {
  const who = await credential(c);
  const id = c.req.param('id')!;
  let row: SpaceRow | undefined;
  if (who.kind === 'write') {
    if (who.row.id !== id) throw unauthorized(`This Write Token belongs to another Space, not ${id}.`);
    row = who.row;
  } else {
    row = await getUserSpace(c.env, who.userId, id);
    if (!row) throw new SpaceError('NOT_FOUND', `No Space with id ${id} in this account. GET /api/spaces lists them.`);
  }
  if (write && spaceStatus(row) === 'expired') {
    throw new SpaceError('SPACE_EXPIRED', 'This Space has expired. Its owner can revive it at /spaces.');
  }
  return row;
}

/** The Space a Share Link token opens: active only. Unknown and private look the same. */
async function shared(c: SpaceContext, token: string) {
  const row = shareTokenSchema.safeParse(token).success ? await getSpaceByShareToken(c.env, token) : undefined;
  if (!row || row.isPrivate) throw new SpaceError('NOT_FOUND', 'No such Space.');
  if (spaceStatus(row) === 'expired') throw new SpaceError('SPACE_EXPIRED', 'This Share Link has expired.');
  return row;
}

/**
 * The signed-in owner's Space, in any status (active, private or expired). Refuses any
 * `Authorization` header so Machine tokens and Write Tokens never reach owner routes.
 */
async function ownerSpace(c: SpaceContext): Promise<SpaceRow> {
  if (c.req.header('Authorization') !== undefined) {
    throw new SpaceError('UNAUTHORIZED', 'Use a browser session, not a token.');
  }
  const { user } = await getSession(c);
  if (!user) throw new SpaceError('UNAUTHORIZED', 'Sign in to open this Space.');
  const id = c.req.param('id');
  const row = id ? await getUserSpace(c.env, user.id, id) : undefined;
  if (!row) throw new SpaceError('NOT_FOUND', 'No such Space.');
  return row;
}

/** `value` parsed with `schema`, or `INVALID_REQUEST` naming the first field that is wrong. */
function parsedBody<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const body = schema.safeParse(value);
  if (body.success) return body.data;
  const issue = body.error.issues[0];
  throw new SpaceError('INVALID_REQUEST', issue ? `${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}` : 'Invalid body.');
}

/** The request's JSON body parsed with `schema`, or `INVALID_REQUEST`. */
async function jsonBody<T extends z.ZodType>(c: SpaceContext, schema: T): Promise<z.output<T>> {
  return parsedBody(schema, await c.req.json().catch(() => undefined));
}

const JSON_FILES_LIMIT = SPACE_LIMITS.jsonBytes;

/** A JSON body that may hold files, read up to `JSON_FILES_LIMIT` bytes and parsed with `schema`. */
async function filesJsonBody<T extends z.ZodType>(c: SpaceContext, schema: T): Promise<z.output<T>> {
  const tooLarge = () => new SpaceError('FILE_TOO_LARGE',
    `A JSON body may be at most ${JSON_FILES_LIMIT / 1024 / 1024} MB. Send bigger files one per request with PUT or POST ${SPACE_WRITER_ROUTES.file('<id>', '<path>')}, or as a multipart upload.`);
  const length = contentLength(c);
  if (length !== null && length > JSON_FILES_LIMIT) throw tooLarge();
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = await readLimited(c.req.raw.body, JSON_FILES_LIMIT, length);
  } catch (error) {
    if (error instanceof BodyTooLarge) throw tooLarge();
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new SpaceError('INVALID_REQUEST', 'The body is not valid JSON.');
  }
  return parsedBody(schema, json);
}

/**
 * The bytes of files sent as JSON. Base64 may be standard or URL-safe, with or without padding, line
 * breaks or a `data:…;base64,` prefix, as agents tend to send it.
 */
function decodeJsonFiles(files: readonly SpaceJsonFile[]): NewSpaceFile[] {
  return files.map(({ path, content, encoding, contentType }) => ({
    path,
    bytes: encoding === 'utf8' ? new TextEncoder().encode(content) : decodeBase64(path, content),
    contentType: contentType ?? null,
  }));
}

/** Each base64 character's 6-bit value by char code, for both alphabets (`+/` and URL-safe `-_`); -1 otherwise. */
const BASE64_VALUES = (() => {
  const values = new Int8Array(128).fill(-1);
  [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].forEach((char, value) => { values[char.charCodeAt(0)] = value; });
  values['-'.charCodeAt(0)] = 62;
  values['_'.charCodeAt(0)] = 63;
  return values;
})();

/**
 * Base64 `content` as bytes, in one pass straight into one buffer, with no intermediate strings: the body
 * already sits in memory several times over. Skips a `data:…,` prefix and whitespace; `=` padding is
 * optional but ends the data.
 */
function decodeBase64(path: string, content: string): Uint8Array<ArrayBuffer> {
  const invalid = () => new SpaceError('INVALID_REQUEST', `${path}: content is not valid base64.`);
  const start = content.startsWith('data:') ? content.indexOf(',') + 1 : 0;
  const bytes = new Uint8Array(Math.floor(((content.length - start) * 3) / 4));
  let size = 0;
  let buffer = 0;
  let bits = 0;
  let padded = false;
  for (let i = start; i < content.length; i++) {
    const code = content.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code === 0x3d) {
      padded = true;
      continue;
    }
    const value = code < 128 ? BASE64_VALUES[code] : -1;
    if (value < 0 || padded) throw invalid();
    buffer = ((buffer << 6) | value) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[size++] = (buffer >> bits) & 0xff;
    }
  }
  // A lone trailing character (6 bits) can't make a byte.
  if (bits >= 6) throw invalid();
  return size === bytes.length ? bytes : bytes.slice(0, size);
}

/** The request's `Content-Length`, or `null` without a valid one. */
function contentLength(c: SpaceContext) {
  const length = c.req.header('Content-Length');
  return length && /^\d+$/.test(length) ? Number(length) : null;
}

const attachment = (path: string) =>
  `attachment; filename*=UTF-8''${encodeURIComponent(path.slice(path.lastIndexOf('/') + 1))}`;

async function rawFileResponse(c: SpaceContext, row: SpaceRow, path: string, { cors }: { cors: boolean }) {
  const opened = await spacesService(c.env).openFile(row, path);
  if (!opened) throw new SpaceError('NOT_FOUND', 'No such file.');
  const { file, object } = opened;
  const headers: Record<string, string> = {
    'Content-Type': file.contentType,
    'Content-Length': String(object.size),
    ETag: object.httpEtag,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': RAW_CSP,
  };
  if (cors) headers['Access-Control-Allow-Origin'] = '*';
  if (!isInertType(file.contentType)) headers['Content-Disposition'] = attachment(file.path);
  return c.body(object.body, 200, headers);
}

async function zipResponse(c: SpaceContext, row: SpaceRow, { cors }: { cors: boolean }) {
  const name = row.title.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'space';
  const headers: Record<string, string> = {
    'Content-Type': 'application/zip',
    'Content-Disposition': attachment(`${name}.zip`),
  };
  if (cors) headers['Access-Control-Allow-Origin'] = '*';
  return c.body(await spacesService(c.env).zip(row), 200, headers);
}

// Account routes: an Agent Key or Machine token.

spacesApi.get('/api/spaces', async (c) => c.json(await spacesService(c.env).list(await account(c))));

spacesApi.post('/api/spaces', async (c) => {
  const userId = await account(c);
  const { files, ...input } = await filesJsonBody(c, spaceCreateWithFilesSchema);
  // Decoded and checked before the Space is made, so a bad file leaves nothing behind.
  const decoded = files ? decodeJsonFiles(files) : [];
  const service = spacesService(c.env);
  if (decoded.length) await service.checkNewFiles(userId, decoded);
  const created = await service.create(userId, input);
  if (!decoded.length) return c.json(created, 201);
  const row = await getUserSpace(c.env, userId, created.space.id);
  if (!row) throw new SpaceError('NOT_FOUND', 'The Space was deleted while its files were being written.');
  try {
    await service.putFiles(row, decoded);
  } catch (error) {
    // Only a race gets here, such as another upload taking the room since the check.
    if (!(error instanceof SpaceError)) throw error;
    throw new SpaceError(error.code, `Created Space ${row.id} (${created.space.shareUrl}), but ${error.message} ` +
      `Send the rest with POST ${SPACE_WRITER_ROUTES.files(row.id)}.`);
  }
  const fresh = (await getUserSpace(c.env, userId, row.id)) ?? row;
  return c.json({ ...created, space: await service.publicSpace(fresh) }, 201);
});

// Writer routes: Write Token, or the owner's Agent Key or Machine token.

spacesApi.get('/api/spaces/:id', async (c) => c.json(await spacesService(c.env).publicSpace(await writer(c, { write: false }))));

spacesApi.patch('/api/spaces/:id', async (c) => {
  const row = await writer(c, { write: true });
  const body = await jsonBody(c, spaceWriterUpdateSchema);
  const service = spacesService(c.env);
  return c.json(await service.publicSpace(await service.update(row, body)));
});

spacesApi.delete('/api/spaces/:id', async (c) => {
  await spacesService(c.env).remove(await writer(c, { write: true }));
  return c.body(null, 204);
});

const FILE_PREFIX = /^\/api\/spaces\/[^/]+\/files\//;

// Several files as JSON, for clients that can only POST JSON. Registered before the raw route below.
spacesApi.post('/api/spaces/:id/files', async (c) => {
  const row = await writer(c, { write: true });
  const { files } = await filesJsonBody(c, spaceFilesUploadSchema);
  return c.json({ files: await spacesService(c.env).putFiles(row, decodeJsonFiles(files)) });
});

// One file as the raw body. `POST` does the same as `PUT`, for clients that can't send `PUT`.
spacesApi.on(['PUT', 'POST'], '/api/spaces/:id/files/*', async (c) => {
  const row = await writer(c, { write: true });
  const path = pathIn(c, FILE_PREFIX);
  const file = await spacesService(c.env).putFile(row, path, {
    body: c.req.raw.body,
    contentType: c.req.header('Content-Type') ?? null,
    contentLength: contentLength(c),
    sha256: c.req.header('X-Content-SHA256') ?? null,
  });
  return c.json(file);
});

spacesApi.delete('/api/spaces/:id/files/*', async (c) => {
  const row = await writer(c, { write: true });
  await spacesService(c.env).deleteFile(row, pathIn(c, FILE_PREFIX));
  return c.body(null, 204);
});

// Multipart uploads, for files over `SPACE_LIMITS.partBytes`.

spacesApi.post('/api/spaces/:id/uploads', async (c) => {
  const row = await writer(c, { write: true });
  return c.json(await spacesService(c.env).startUpload(row, await jsonBody(c, spaceUploadStartSchema)));
});

spacesApi.put('/api/spaces/:id/uploads/:upload/parts/:part', async (c) => {
  const row = await writer(c, { write: true });
  const part = c.req.param('part');
  const partNumber = /^\d{1,5}$/.test(part) ? Number(part) : 0;
  if (partNumber < 1 || partNumber > SPACE_MAX_PARTS) {
    throw new SpaceError('INVALID_REQUEST', `A part number is 1 to ${SPACE_MAX_PARTS}.`);
  }
  return c.json(await spacesService(c.env).uploadPart(row, c.req.param('upload'), partNumber, {
    body: c.req.raw.body,
    contentLength: contentLength(c),
  }));
});

spacesApi.post('/api/spaces/:id/uploads/:upload/complete', async (c) => {
  const row = await writer(c, { write: true });
  return c.json(await spacesService(c.env).completeUpload(row, c.req.param('upload'), await jsonBody(c, spaceUploadCompleteSchema)));
});

spacesApi.delete('/api/spaces/:id/uploads/:upload', async (c) => {
  // Allowed on an expired Space too, so a writer can always clean up.
  await spacesService(c.env).abortUpload(await writer(c, { write: false }), c.req.param('upload'));
  return c.body(null, 204);
});

// Owner session routes (active, private, and expired Spaces; no CORS).

spacesApi.get('/api/owner/spaces/:id/raw/*', async (c) => {
  const row = await ownerSpace(c);
  return rawFileResponse(c, row, pathIn(c, /^\/api\/owner\/spaces\/[^/]+\/raw\//), { cors: false });
});

spacesApi.get('/api/owner/spaces/:id/download.zip', async (c) => {
  const row = await ownerSpace(c);
  return zipResponse(c, row, { cors: false });
});

// Public Share Link routes.

/** `/s/<token>` (by `Accept`: JSON, else the Markdown digest; browsers get the viewer before this), `.md`, `.json`. */
spacesApi.on('GET', ['/s/:name', '/s/:name/'], async (c) => {
  const [, token, suffix] = c.req.param('name').match(/^(.*?)(\.md|\.json)?$/)!;
  const row = await shared(c, token);
  const accept = c.req.header('Accept') ?? '';
  const json = suffix === '.json' || (!suffix && acceptQuality(accept, ['application/json']) > acceptQuality(accept, ['text/markdown']));
  if (!suffix) c.header('Vary', 'Accept');
  const service = spacesService(c.env);
  if (json) return c.json(await service.publicSpace(row));
  return c.body(await service.digest(row), 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
});

spacesApi.get('/s/:token/raw/*', async (c) => {
  const row = await shared(c, c.req.param('token'));
  return rawFileResponse(c, row, pathIn(c, /^\/s\/[^/]+\/raw\//), { cors: true });
});

spacesApi.get('/s/:token/download.zip', async (c) => {
  const row = await shared(c, c.req.param('token'));
  return zipResponse(c, row, { cors: true });
});

/**
 * Upgrade to the Space's `SpaceHub`, which sends `SpaceEvent`s until the Share Link stops working. The hub
 * gets the Space's state as checked here; if it knows newer state, or that the link was turned off, D1 is
 * read again: a link rotated, made private, deleted or expired meanwhile fails like any other, and otherwise
 * the hub is caught up with the fresh state and the upgrade retried once.
 */
spacesApi.get('/s/:token/ws', async (c) => {
  let row = await shared(c, c.req.param('token'));
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
    throw new SpaceError('INVALID_REQUEST', 'Expected a WebSocket upgrade.');
  }
  const hub = c.env.SPACE_HUB.get(c.env.SPACE_HUB.idFromName(row.id));
  const forward = () => {
    const headers = new Headers(c.req.raw.headers);
    headers.set(HUB_STATE_HEADER, JSON.stringify(hubStateOf(row)));
    return hub.fetch(new Request(c.req.raw, { headers }));
  };
  for (let attempt = 0; ; attempt++) {
    const response = await forward();
    if (response.status !== HUB_STALE_STATUS) return response;
    if (attempt === 1) throw new SpaceError('NOT_FOUND', 'No such Space.');
    row = await shared(c, row.shareToken);
  }
});
