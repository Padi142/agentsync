import {
  CONNECTION_LIMIT, type Connection, type ConnectResult, type ToolAccess, type ToolConnection, type ToolDetail, type ToolErrorCode, type ToolList, type ToolResult,
} from '@agentsync/contract';
import { ProtocolError, SdkHttpError } from '@modelcontextprotocol/client';
import { and, asc, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import { getAppOrigin } from '../auth';
import { createDb } from '../db';
import { agentKey, connection, connectionKey, type StoredTool } from '../db/schema';
import type { Env } from '../env';
import { callTool, finishSignIn, readTools, SignInNeeded, type McpServer, type ServerTool, type TokenStore } from './mcp';
import { openSecret, sealSecret, type ConnectionSecret } from './secret';

type ConnectionRow = typeof connection.$inferSelect;

/** A tool an Agent Key may call, and the Connection it belongs to. */
export interface ToolTarget {
  row: ConnectionRow;
  tool: StoredTool;
}

/** How long one request keeps others from refreshing the same OAuth tokens. The refresh itself gives up well before. */
const REFRESH_LEASE_MS = 30_000;
const REFRESH_POLL_MS = 1000;
/** `GET /api/tools` cuts descriptions here: some servers write pages for each tool. */
const SHORT_DESCRIPTION = 200;

/** Where an MCP server's sign-in sends the browser back to. */
export const SIGN_IN_CALLBACK = '/connections/callback';

/** Why a Connection couldn't be made, for its owner to read. */
export class ConnectError extends Error {
  constructor(readonly code: 'NAME_TAKEN' | 'CONNECTION_LIMIT' | 'CONNECT_FAILED', message: string) { super(message); }
}

/** Why an agent's tool request failed, worded for the agent. */
export class ToolError extends Error {
  constructor(readonly code: ToolErrorCode, message: string) { super(message); }
}

/** What went wrong with an MCP server, in one line. A non-MCP URL often answers with a whole HTML page, which is left out. */
function reason(error: unknown) {
  if (error instanceof SdkHttpError) return `the server answered with status ${error.status}`;
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

/** Whether the MCP server turned the credentials down. During version negotiation the SDK says so only in the message. */
const refused = (error: unknown) =>
  error instanceof SignInNeeded || (error instanceof SdkHttpError && error.status === 401) || (error instanceof Error && error.message.includes('HTTP 401'));

/** The header as sent. People paste the bare token, but `Authorization` needs its scheme. */
const keyHeader = (name: string, value: string) =>
  ({ name, value: name.toLowerCase() === 'authorization' && !value.includes(' ') ? `Bearer ${value}` : value });

const shorten = (text: string) => (text.length > SHORT_DESCRIPTION ? `${text.slice(0, SHORT_DESCRIPTION).trimEnd()}…` : text);

/**
 * What the server offers now, with the access each tool has in `current`. A tool loses `on` if it said it only reads
 * and no longer does. A new one starts `on` if it says it only reads, and otherwise asks.
 */
function withAccess(tools: ServerTool[], current: readonly StoredTool[]): StoredTool[] {
  const before = new Map(current.map((tool) => [tool.name, tool]));
  return tools.map((tool) => {
    const old = before.get(tool.name);
    const keeps = old && !(old.access === 'on' && old.readOnly && !tool.readOnly);
    return { ...tool, access: keeps ? old.access : tool.readOnly ? 'on' : 'ask' };
  });
}

/** A Connection's tools for its agents, without those that are off. */
const offered = (tools: StoredTool[]): ToolDetail[] =>
  tools.filter((tool) => tool.access !== 'off').map(({ access, ...tool }) => ({ ...tool, needsApproval: access === 'ask' }));

const publicConnection = ({ id, name, url, header, status, tools }: ConnectionRow, keyIds: string[]): Connection => ({
  id, name, url, header, status, keyIds,
  tools: tools.map(({ inputSchema: _, ...tool }) => tool),
});

/** The user's Connections (remote MCP servers) and calls to their tools. */
export function connectionsService(env: Env) {
  const db = createDb(env);
  const redirectUrl = getAppOrigin(env) + SIGN_IN_CALLBACK;

  const owned = (userId: string, id: string) =>
    db.select().from(connection).where(and(eq(connection.id, id), eq(connection.userId, userId))).get();
  const keyIds = async (id: string) =>
    (await db.select({ keyId: connectionKey.keyId }).from(connectionKey).where(eq(connectionKey.connectionId, id)).all()).map((row) => row.keyId);

  /**
   * Save `changes`, and the tools `next` makes of those stored now. Reading a server's tools takes seconds, and the
   * owner may turn one off meanwhile, so this tries again rather than write over a change it hasn't seen.
   */
  const saveTools = async (id: string, next: (current: StoredTool[]) => StoredTool[], changes: Partial<Pick<ConnectionRow, 'status' | 'secret'>> = {}) => {
    for (let tries = 0; tries < 10; tries++) {
      const row = await db.select({ tools: connection.tools }).from(connection).where(eq(connection.id, id)).get();
      if (!row) return null;
      const saved = await db.update(connection).set({ ...changes, tools: next(row.tools) })
        .where(and(eq(connection.id, id), eq(connection.tools, row.tools))).returning().get();
      if (saved) return saved;
    }
    throw new Error('The tools kept changing while they were saved.');
  };

  /** The MCP server of a stored Connection. Refreshed tokens are saved as they arrive. */
  const serverOf = async ({ id, url, header, secret: sealed }: ConnectionRow): Promise<McpServer> => {
    const secret = await openSecret(env, id, sealed);
    /** The lease this request holds. Its value tells it from a later one. */
    let lease: Date | null = null;
    /** The SDK is about to save tokens that came from the store. */
    let alreadySaved = false;
    const held = () => and(eq(connection.id, id), lease ? eq(connection.refreshingUntil, lease) : undefined);
    const store: TokenStore = {
      async claimRefresh(refreshToken) {
        for (const deadline = Date.now() + REFRESH_LEASE_MS + 2 * REFRESH_POLL_MS; Date.now() < deadline;) {
          const until = new Date(Date.now() + REFRESH_LEASE_MS);
          const claimed = await db.update(connection).set({ refreshingUntil: until })
            .where(and(eq(connection.id, id), or(isNull(connection.refreshingUntil), lt(connection.refreshingUntil, new Date()))))
            .returning({ secret: connection.secret }).get();
          if (claimed) {
            lease = until;
            const { tokens } = await openSecret(env, id, claimed.secret);
            if (!tokens || tokens.refresh_token === refreshToken) return null;
            await store.releaseRefresh();
            alreadySaved = true;
            return tokens;
          }
          await new Promise((resolve) => { setTimeout(resolve, REFRESH_POLL_MS); });
        }
        throw new Error('another request is still renewing the sign-in');
      },
      // Tokens from a refresh are saved only while its lease holds: a new sign-in ends it, and has newer ones.
      async save() {
        if (alreadySaved) {
          alreadySaved = false;
          return;
        }
        await db.update(connection).set({ secret: await sealSecret(env, id, secret), refreshingUntil: null }).where(held()).run();
        lease = null;
      },
      async releaseRefresh() {
        if (lease) await db.update(connection).set({ refreshingUntil: null }).where(held()).run();
        lease = null;
      },
    };
    return { url, secret, redirectUrl, usesKey: header !== null, store };
  };

  /** Read the tools, or find out where to sign in (`tools` is then `null`). Fails with `CONNECT_FAILED` if neither works. */
  const probe = async (server: McpServer) => {
    try {
      return { status: 'ready' as const, tools: await readTools(server), authorizeUrl: null };
    } catch (error) {
      if (error instanceof SignInNeeded && error.authorizeUrl) {
        return { status: 'signed_out' as const, tools: null, authorizeUrl: error.authorizeUrl };
      }
      // The SDK has no error class of its own for this. GitHub's server is one example.
      if (error instanceof Error && error.message.includes('dynamic client registration')) {
        throw new ConnectError('CONNECT_FAILED', 'This server only works with an API key. Add one under "Use an API key".');
      }
      throw new ConnectError('CONNECT_FAILED', refused(error) ? 'The server refused the key.' : `Could not connect: ${reason(error)}.`);
    }
  };

  /** The Connections an Agent Key was given. */
  const reachable = (keyId: string) =>
    db.select({ connection }).from(connection)
      .innerJoin(connectionKey, eq(connectionKey.connectionId, connection.id))
      .where(eq(connectionKey.keyId, keyId)).orderBy(asc(connection.name)).all()
      .then((rows) => rows.map((row) => row.connection));

  const reachableTool = async (keyId: string, connectionName: string, toolName: string): Promise<ToolTarget> => {
    const row = await reachableConnection(keyId, connectionName);
    const tool = row.tools.find((candidate) => candidate.name === toolName);
    if (!tool) throw new ToolError('NOT_FOUND', `${connectionName} has no tool "${toolName}". GET /api/tools lists them.`);
    if (tool.access === 'off') throw new ToolError('NOT_ALLOWED', `The account owner has turned off ${connectionName}/${toolName}. Ask them if you need it; don't work around it.`);
    return { row, tool };
  };

  const reachableConnection = async (keyId: string, name: string) => {
    const row = (await reachable(keyId)).find((candidate) => candidate.name === name);
    if (!row) throw new ToolError('NOT_FOUND', `This key has no connection "${name}". GET /api/tools lists what it can use.`);
    return row;
  };
  const signedOut = (name: string) =>
    new ToolError('SIGNED_OUT', `${name} needs the account owner to sign in again at ${getAppOrigin(env)}/tools. Tell them; retrying won't help until they have.`);

  return {
    async list(userId: string): Promise<Connection[]> {
      const rows = await db.select().from(connection).where(eq(connection.userId, userId)).orderBy(asc(connection.name)).all();
      const grants = await db.select({ connectionId: connectionKey.connectionId, keyId: connectionKey.keyId }).from(connectionKey)
        .innerJoin(connection, eq(connection.id, connectionKey.connectionId)).where(eq(connection.userId, userId)).all();
      return rows.map((row) => publicConnection(row, grants.filter((grant) => grant.connectionId === row.id).map((grant) => grant.keyId)));
    },

    async create(userId: string, input: { name: string; url: string; header?: ConnectionSecret['header'] }): Promise<ConnectResult> {
      const { protocol } = new URL(input.url);
      // Plain HTTP would send credentials in the clear. Only a local dev server, itself on HTTP, may use it.
      if (protocol !== 'https:' && !(protocol === 'http:' && redirectUrl.startsWith('http:'))) {
        throw new ConnectError('CONNECT_FAILED', 'The URL must start with https://.');
      }
      const existing = await db.select({ name: connection.name }).from(connection).where(eq(connection.userId, userId)).all();
      if (existing.some((row) => row.name === input.name)) throw new ConnectError('NAME_TAKEN', `You already have a Connection named ${input.name}.`);
      if (existing.length >= CONNECTION_LIMIT) throw new ConnectError('CONNECTION_LIMIT', `You have ${CONNECTION_LIMIT} Connections, the most an account can have.`);

      const secret: ConnectionSecret = input.header ? { header: keyHeader(input.header.name, input.header.value) } : {};
      const { authorizeUrl, status, tools } = await probe({ url: input.url, secret, redirectUrl, usesKey: !!input.header });
      const id = crypto.randomUUID();
      const row: ConnectionRow = {
        id, userId, name: input.name, url: input.url, status, tools: withAccess(tools ?? [], []), header: input.header?.name ?? null,
        secret: await sealSecret(env, id, secret), refreshingUntil: null, createdAt: new Date(),
      };
      const inserted = await db.insert(connection).values(row).onConflictDoNothing().run();
      if (!inserted.meta.changes) throw new ConnectError('NAME_TAKEN', `You already have a Connection named ${input.name}.`);
      return { connection: publicConnection(row, []), authorizeUrl };
    },

    async refresh(userId: string, id: string, key?: string): Promise<ConnectResult | null> {
      const row = await owned(userId, id);
      if (!row) return null;
      const server = await serverOf(row);
      const newKey = row.header !== null && key !== undefined;
      if (newKey) server.secret.header = keyHeader(row.header!, key);
      const { authorizeUrl, status, tools } = await probe(server);
      // Otherwise the secret stays as it is stored: a call may have refreshed its tokens meanwhile.
      const secret = newKey || authorizeUrl ? { secret: await sealSecret(env, id, server.secret) } : {};
      const saved = await saveTools(id, (current) => (tools ? withAccess(tools, current) : current), { status, ...secret });
      return saved && { connection: publicConnection(saved, await keyIds(id)), authorizeUrl };
    },

    async update(userId: string, id: string, input: { access?: Record<string, ToolAccess>; keyIds?: string[] }): Promise<Connection | null> {
      let row = await owned(userId, id) ?? null;
      if (row && input.access) {
        const access = new Map(Object.entries(input.access));
        row = await saveTools(id, (current) => current.map((tool) => ({ ...tool, access: access.get(tool.name) ?? tool.access })));
      }
      if (!row) return null;
      if (input.keyIds) {
        // Only the user's own keys: another account's id is dropped.
        const keys = input.keyIds.length
          ? await db.select({ keyId: agentKey.id }).from(agentKey).where(and(eq(agentKey.userId, userId), inArray(agentKey.id, input.keyIds))).all()
          : [];
        const clear = db.delete(connectionKey).where(eq(connectionKey.connectionId, id));
        if (keys.length) await db.batch([clear, db.insert(connectionKey).values(keys.map(({ keyId }) => ({ connectionId: id, keyId })))]);
        else await clear.run();
      }
      return publicConnection(row, await keyIds(id));
    },

    async remove(userId: string, id: string) {
      const result = await db.delete(connection).where(and(eq(connection.id, id), eq(connection.userId, userId))).run();
      return result.meta.changes > 0;
    },

    /** Finish the sign-in whose callback brought `query`. `false` if it matches none of this user's. */
    async finishSignIn(userId: string, query: URLSearchParams): Promise<boolean> {
      const state = query.get('state');
      if (!state) return false;
      const waiting = await db.select().from(connection).where(eq(connection.userId, userId)).all();
      for (const row of waiting) {
        const server = await serverOf(row);
        if (server.secret.state !== state) continue;
        await finishSignIn(server, query);
        await server.store?.save();
        const { status, tools } = await probe(server);
        await saveTools(row.id, (current) => (tools ? withAccess(tools, current) : current), { status });
        return status === 'ready';
      }
      return false;
    },

    /** What an Agent Key can use, with descriptions cut short. */
    async tools(keyId: string): Promise<ToolList> {
      return { connections: (await reachable(keyId)).map(({ name, status, tools }) => ({
        name, status, tools: offered(tools).map(({ inputSchema: _, ...tool }) => ({ ...tool, description: shorten(tool.description) })),
      })) };
    },

    /** One of an Agent Key's Connections, with everything needed to call its tools. */
    async connection(keyId: string, connectionName: string): Promise<ToolConnection> {
      const { name, status, tools } = await reachableConnection(keyId, connectionName);
      return { name, status, tools: offered(tools) };
    },

    async tool(keyId: string, connectionName: string, toolName: string): Promise<ToolDetail> {
      const { tool } = await reachableTool(keyId, connectionName, toolName);
      return offered([tool])[0]!;
    },

    /** The tool an Agent Key wants to call. Fails if it may not, or if the Connection is signed out. */
    async target(keyId: string, connectionName: string, toolName: string) {
      const target = await reachableTool(keyId, connectionName, toolName);
      if (target.row.status === 'signed_out') throw signedOut(target.row.name);
      return target;
    },

    /** Call a tool that `target` allowed. */
    async execute({ row, tool }: ToolTarget, args: Record<string, unknown>): Promise<ToolResult> {
      try {
        const { content, structuredContent, isError = false } = await callTool(await serverOf(row), tool.name, args);
        return { isError, content, structuredContent };
      } catch (error) {
        // The server answered, but turned the call down, e.g. for arguments it can't use. To the agent that is a failed tool.
        if (error instanceof ProtocolError) return { isError: true, content: [{ type: 'text', text: error.message }] };
        if (refused(error)) {
          // Unless the owner signed in again while this call ran.
          await db.update(connection).set({ status: 'signed_out' }).where(and(eq(connection.id, row.id), eq(connection.secret, row.secret))).run();
          throw signedOut(row.name);
        }
        throw new ToolError('SERVER_FAILED', `${row.name} did not answer the call: ${reason(error)}. It may still have run, so check before repeating a call that changes something.`);
      }
    },
  };
}
