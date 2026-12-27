import {
  TOOL_ERROR_STATUS, TOOL_LIMITS, TOOL_ROUTES, type ToolCall, type ToolConnection, type ToolDetail, type ToolList,
} from '@agentsync/contract';
import { Hono, type Context } from 'hono';
import { getAppOrigin, getSession } from '../auth';
import { toolCallsService } from '../connections/calls';
import { connectionsService, SIGN_IN_CALLBACK, ToolError } from '../connections/service';
import { authenticateAgentKey } from '../db/agent-keys';
import type { Env } from '../env';
import { BodyTooLarge, readLimited } from '../spaces/storage';

type HonoEnv = { Bindings: Env };

/**
 * The tool routes (`TOOL_ROUTES`): plain HTTP for agents that can't use MCP themselves. They read only an Agent
 * Key in the `Authorization` header, never a cookie. Beside them, the callback an MCP server's sign-in returns
 * to, which reads only the owner's browser session.
 */
export const toolsApi = new Hono<HonoEnv>();

toolsApi.onError((error, c) => {
  if (!(error instanceof ToolError)) throw error;
  return c.json({ error: { code: error.code, message: error.message } }, TOOL_ERROR_STATUS[error.code]);
});

/** The Agent Key the request carries. */
async function agentOf(c: Context<HonoEnv>) {
  const guide = `${getAppOrigin(c.env)}/docs/tools-api.md`;
  const token = c.req.header('Authorization')?.trim().match(/^(?:Bearer\s+)?(\S+)$/i)?.[1];
  if (!token) throw new ToolError('UNAUTHORIZED', `No key was sent. Send the Agent Key in the header \`Authorization: Bearer ask_…\`. See ${guide}.`);
  const agent = await authenticateAgentKey(c.env, token);
  if (!agent) throw new ToolError('UNAUTHORIZED', `This is not a working Agent Key: it was mistyped or revoked. They start with \`ask_\`. See ${guide}.`);
  return agent;
}

/** The tool's arguments: the JSON body, which must be an object. No body means no arguments. */
async function toolArguments(c: Context<HonoEnv>): Promise<Record<string, unknown>> {
  const bytes = await readLimited(c.req.raw.body, TOOL_LIMITS.argsBytes).catch((error: unknown) => {
    if (!(error instanceof BodyTooLarge)) throw error;
    throw new ToolError('INVALID_REQUEST', `The arguments can be at most ${TOOL_LIMITS.argsBytes / 1000} KB.`);
  });
  const text = new TextDecoder().decode(bytes);
  if (!text.trim()) return {};
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ToolError('INVALID_REQUEST', 'The body is not valid JSON.');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ToolError('INVALID_REQUEST', "The body must be a JSON object with the tool's arguments, e.g. {\"query\": \"…\"}.");
  }
  return { ...body };
}

/** 202 while the call still waits or runs. */
const callAnswer = (c: Context<HonoEnv>, call: ToolCall) => c.json(call, call.status === 'waiting' || call.status === 'running' ? 202 : 200);

toolsApi.get(TOOL_ROUTES.tools, async (c) =>
  c.json(await connectionsService(c.env).tools((await agentOf(c)).keyId) satisfies ToolList));

toolsApi.get('/api/tools/:connection', async (c) =>
  c.json(await connectionsService(c.env).connection((await agentOf(c)).keyId, c.req.param('connection')) satisfies ToolConnection));

toolsApi.get('/api/tools/:connection/:tool', async (c) =>
  c.json(await connectionsService(c.env).tool((await agentOf(c)).keyId, c.req.param('connection'), c.req.param('tool')) satisfies ToolDetail));

toolsApi.post('/api/tools/:connection/:tool', async (c) => {
  const agent = await agentOf(c);
  const args = await toolArguments(c);
  return callAnswer(c, await toolCallsService(c.env).call(agent, c.req.param('connection'), c.req.param('tool'), args));
});

toolsApi.get('/api/tool-calls/:id', async (c) => {
  const { keyId } = await agentOf(c);
  const wait = Math.min(Math.max(Number(c.req.query('wait')) || 0, 0), TOOL_LIMITS.waitSeconds);
  return callAnswer(c, await toolCallsService(c.env).get(keyId, c.req.param('id'), wait * 1000));
});

toolsApi.get(SIGN_IN_CALLBACK, async (c) => {
  const { user } = await getSession(c);
  if (!user) return c.redirect('/', 303);
  const done = await connectionsService(c.env).finishSignIn(user.id, new URL(c.req.url).searchParams).catch(() => {
    // Never log the code, tokens, or provider error payloads.
    console.error('[connections] An MCP server sign-in could not be finished.');
    return false;
  });
  return c.redirect(done ? '/tools' : '/tools?signIn=failed', 303);
});
