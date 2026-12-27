import { TOOL_ROUTES, type ToolCall, type ToolList } from '@agentsync/contract';
import type { Miniflare } from 'miniflare';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../src/api';
import type { Env } from '../src/env';
import { createTestEnv, origin, resetDb, rpcClient } from './helpers';

const identity = (id: string) => ({ id, email: `${id}@example.com`, firstName: id, lastName: null, emailVerified: true, profilePictureUrl: null });
vi.mock('@workos-inc/node', async (importOriginal) => {
  const { WorkOS } = await importOriginal<typeof import('@workos-inc/node')>();
  return { WorkOS: class extends WorkOS {
    constructor(...args: ConstructorParameters<typeof WorkOS>) {
      super(...args);
      // The cookie's value is the user's id.
      this.userManagement.loadSealedSession = (({ sessionData }: { sessionData: string }) => ({
        authenticate: async () => ({ authenticated: true, user: identity(sessionData), sessionId: 'session' }),
      })) as never;
    }
  } };
});

const MCP_URL = 'https://mcp.example.com/mcp';
const SECRET = 'Bearer upstream-secret';
/** The tools the fake MCP server was asked to run. */
const calls: string[] = [];
/** Runs while the fake server lists its tools, to stage a race with that. */
let whileListing: (() => Promise<unknown>) | undefined;

/** A stateless MCP server that wants `SECRET`, with one tool that only reads and one that doesn't. */
async function fakeMcp(request: Request) {
  if (request.headers.get('Authorization') !== SECRET) return new Response(null, { status: 401 });
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const { id, method, params } = await request.json() as { id?: number; method: string; params?: { name: string } };
  if (id === undefined) return new Response(null, { status: 202 });
  const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize': return answer({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mail', version: '1' } });
    case 'tools/list': await whileListing?.(); return answer({ tools: [
      { name: 'search', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      { name: 'send', inputSchema: { type: 'object' } },
    ] });
    case 'tools/call':
      calls.push(params!.name);
      return answer({ content: [{ type: 'text', text: `ran ${params!.name}` }] });
    default: return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
}

let mf: Miniflare;
let env: Env;
beforeAll(async () => { ({ mf, env } = await createTestEnv()); });
afterAll(async () => { await mf?.dispose(); });
beforeEach(async () => {
  await resetDb(env);
  calls.length = 0;
  whileListing = undefined;
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const request = new Request(input, init);
    return request.url === MCP_URL ? fakeMcp(request) : realFetch(input, init);
  });
});
afterEach(() => { vi.restoreAllMocks(); });

const browser = (user: string) => rpcClient(env, { cookie: `wos-session=${user}` });
const request = (key: string, path: string, body?: unknown) =>
  api.fetch(new Request(`${origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${key}` }, body: body === undefined ? null : JSON.stringify(body),
  }), env);
const errorCode = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;

describe('what an Agent Key can reach', () => {
  it('only the Connections it was given, and only their tools that are not off', async () => {
    const alice = browser('alice');
    const { key, agentKey } = await alice.agentKeys.create({ name: 'Dot' });
    const { key: other } = await alice.agentKeys.create({ name: 'Other' });
    const { connection } = await alice.connections.create({ name: 'mail', url: MCP_URL, header: { name: 'Authorization', value: SECRET } });

    // Nothing is given by default.
    expect(await (await request(key, TOOL_ROUTES.tools)).json()).toEqual({ connections: [] });
    expect(await errorCode(await request(key, TOOL_ROUTES.tool('mail', 'search'), {}))).toBe('NOT_FOUND');

    await alice.connections.update({ connectionId: connection.id, keyIds: [agentKey.id] });
    const { connections } = await (await request(key, TOOL_ROUTES.tools)).json() as ToolList;
    // `send` doesn't say it only reads, so it needs approval until the owner allows it.
    expect(connections.map(({ name, tools }) => [name, tools.map((tool) => [tool.name, tool.needsApproval])])).toEqual([['mail', [['search', false], ['send', true]]]]);
    expect(await (await request(key, TOOL_ROUTES.tool('mail', 'search'), {})).json()).toMatchObject({ status: 'done', isError: false, content: [{ text: 'ran search' }] });
    expect(await errorCode(await request(other, TOOL_ROUTES.tool('mail', 'search'), {}))).toBe('NOT_FOUND');
    expect(calls).toEqual(['search']);

    await alice.connections.update({ connectionId: connection.id, access: { search: 'off', send: 'on' } });
    // Reading the tools again keeps the owner's choices, even one made meanwhile.
    await alice.connections.update({ connectionId: connection.id, access: { search: 'on' } });
    whileListing = () => alice.connections.update({ connectionId: connection.id, access: { search: 'off' } });
    await alice.connections.refresh({ connectionId: connection.id });
    whileListing = undefined;
    expect((await request(key, TOOL_ROUTES.tool('mail', 'send'), {})).status).toBe(200);
    expect(await errorCode(await request(key, TOOL_ROUTES.tool('mail', 'search'), {}))).toBe('NOT_ALLOWED');

    await alice.agentKeys.revoke({ keyId: agentKey.id });
    expect((await request(key, TOOL_ROUTES.tool('mail', 'send'), {})).status).toBe(401);
  });

  it("nothing across accounts, and a Connection's credentials never leave the server or sit in the database", async () => {
    const { connection } = await browser('alice').connections.create({ name: 'mail', url: MCP_URL, header: { name: 'Authorization', value: SECRET } });
    const bob = browser('bob');
    const { key, agentKey } = await bob.agentKeys.create({ name: 'Bot' });
    await expect(bob.connections.update({ connectionId: connection.id, keyIds: [agentKey.id] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(bob.connections.refresh({ connectionId: connection.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // Alice can't give hers to a key that isn't hers either.
    expect((await browser('alice').connections.update({ connectionId: connection.id, keyIds: [agentKey.id] })).keyIds).toEqual([]);
    expect(await (await request(key, TOOL_ROUTES.tools)).json()).toEqual({ connections: [] });

    const stored = await env.DB.prepare('SELECT * FROM connection').first();
    for (const shown of [stored, await browser('alice').connections.list()]) expect(JSON.stringify(shown)).not.toContain('upstream-secret');
  });
});

describe('a call that needs approval', () => {
  async function setUp() {
    const alice = browser('alice');
    const { key, agentKey } = await alice.agentKeys.create({ name: 'Dot' });
    const { connection } = await alice.connections.create({ name: 'mail', url: MCP_URL, header: { name: 'Authorization', value: SECRET } });
    await alice.connections.update({ connectionId: connection.id, keyIds: [agentKey.id] });
    const send = async (args: object = { to: 'bob', text: { a: 1, b: 2 } }) => (await request(key, TOOL_ROUTES.tool('mail', 'send'), args)).json() as Promise<ToolCall>;
    const look = async (id: string) => (await request(key, TOOL_ROUTES.call(id))).json() as Promise<ToolCall>;
    return { alice, key, connection, send, look };
  }

  it('runs once, when its owner approves it, however often the agent sends it', async () => {
    const { alice, send, look } = await setUp();
    const [{ id, status }, again] = await Promise.all([send(), send({ text: { b: 2, a: 1 }, to: 'bob' })]);
    expect(status).toBe('waiting');
    expect(again.id).toBe(id);
    expect((await alice.toolCalls.list()).waiting).toMatchObject([{ id, agent: 'Dot', connection: 'mail', tool: 'send', args: '{"text":{"a":1,"b":2},"to":"bob"}' }]);
    await expect(browser('bob').toolCalls.decide({ callId: id, approve: true })).rejects.toMatchObject({ code: 'NOT_WAITING' });
    expect(calls).toEqual([]);

    const decisions = await Promise.allSettled([1, 2].map(() => alice.toolCalls.decide({ callId: id, approve: true })));
    expect(decisions.filter((decision) => decision.status === 'fulfilled')).toHaveLength(1);
    // Told "approved", the agent sends it again instead of asking how it went, perhaps only days later.
    await env.DB.prepare('UPDATE tool_call SET expires_at = 1 WHERE id = ?').bind(id).run();
    expect(await send()).toMatchObject({ id, status: 'done', content: [{ text: 'ran send' }] });
    expect(calls).toEqual(['send']);
    // Having seen the result, it means a new call.
    expect(await send()).toMatchObject({ status: 'waiting' });
    expect(await look(id)).toMatchObject({ status: 'done' });
  });

  it("doesn't run once rejected, expired, or no longer allowed, and is only its own agent's to see", async () => {
    const { alice, connection, send, look } = await setUp();
    const rejected = await send({ to: 'rejected' });
    await alice.toolCalls.decide({ callId: rejected.id, approve: false });
    expect((await look(rejected.id)).status).toBe('rejected');
    await expect(alice.toolCalls.decide({ callId: rejected.id, approve: true })).rejects.toMatchObject({ code: 'NOT_WAITING' });

    const expired = await send({ to: 'expired' });
    await env.DB.prepare('UPDATE tool_call SET expires_at = 1 WHERE id = ?').bind(expired.id).run();
    await expect(alice.toolCalls.decide({ callId: expired.id, approve: true })).rejects.toMatchObject({ code: 'NOT_WAITING' });
    expect((await look(expired.id)).status).toBe('expired');

    const revoked = await send({ to: 'revoked' });
    await alice.connections.update({ connectionId: connection.id, keyIds: [] });
    await alice.toolCalls.decide({ callId: revoked.id, approve: true });
    expect((await look(revoked.id)).status).toBe('failed');
    expect(calls).toEqual([]);

    const { key: other } = await alice.agentKeys.create({ name: 'Other' });
    expect(await errorCode(await request(other, TOOL_ROUTES.call(revoked.id)))).toBe('NOT_FOUND');
  });
});
