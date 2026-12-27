import { TOOL_LIMITS, type LoggedCall, type ToolCall, type ToolResult } from '@agentsync/contract';
import { and, asc, count, desc, eq, getTableColumns, gt, lt, ne, or, sql } from 'drizzle-orm';
import { getAppOrigin } from '../auth';
import { createDb } from '../db';
import type { authenticateAgentKey } from '../db/agent-keys';
import { toolCall } from '../db/schema';
import type { Env } from '../env';
import { resultText } from '../tool-result';
import { connectionsService, ToolError, type ToolTarget } from './service';

type CallRow = typeof toolCall.$inferSelect;
type Agent = NonNullable<Awaited<ReturnType<typeof authenticateAgentKey>>>;

const HOUR_MS = 60 * 60 * 1000;
/** A call takes at most about two minutes. One that seems to run for longer lost its Worker. */
const LOST_MS = 5 * 60 * 1000;
const POLL_MS = 2000;
/** How much of the arguments and the note the log keeps and shows. */
const LOG_CHARS = 5000;
const RECENT = 50;

/** Arguments as JSON with sorted keys, so that the same call reads the same however its agent wrote it. */
const canonicalJson = (args: Record<string, unknown>) => JSON.stringify(args, (_, value: unknown) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value);

/** The status now: a stored `waiting` or `running` can have run out. */
function statusOf(row: Pick<CallRow, 'status' | 'expiresAt' | 'updatedAt'>, now = Date.now()): LoggedCall['status'] {
  if (row.status === 'waiting' && row.expiresAt && row.expiresAt.getTime() <= now) return 'expired';
  if (row.status === 'running' && row.updatedAt.getTime() <= now - LOST_MS) return 'failed';
  return row.status;
}

/** Tool calls by Agent Keys: running them, holding those that need the owner's approval, and the log of all of them. */
export function toolCallsService(env: Env) {
  const db = createDb(env);
  const connections = connectionsService(env);
  const origin = getAppOrigin(env);

  /** The call as its agent sees it. */
  const answer = (row: CallRow): ToolCall => {
    const { id } = row;
    const status = statusOf(row);
    switch (status) {
      case 'waiting': return {
        id, status, approveUrl: `${origin}/tools`,
        message: `The account owner must approve this call at ${origin}/tools. Tell them, then GET ${origin}/api/tool-calls/${id}?wait=${TOOL_LIMITS.waitSeconds} until the status changes. Don't make the call another way.`,
      };
      case 'running': return { id, status, message: 'The call is running. Ask again in a few seconds.' };
      case 'rejected': return { id, status, message: "The account owner rejected this call. Don't repeat it unless they ask you to." };
      case 'expired': return { id, status, message: `Nobody approved this call within ${TOOL_LIMITS.waitingHours} hours, so it never ran.` };
      default: return row.result
        ? { id, status: 'done', ...row.result }
        : { id, status: 'failed', message: row.note ?? 'AgentSync lost track of this call. It may have run, so check before repeating it.' };
    }
  };

  /** `answer`, remembering when the agent has seen how the call ended. */
  const collect = async (row: CallRow) => {
    const call = answer(row);
    if (call.status !== 'waiting' && call.status !== 'running' && !row.collected) {
      await db.update(toolCall).set({ collected: true }).where(eq(toolCall.id, row.id)).run();
    }
    return call;
  };

  const settle = (id: string, changes: Partial<Pick<CallRow, 'status' | 'result' | 'note'>>) =>
    db.update(toolCall).set({ ...changes, note: changes.note?.slice(0, LOG_CHARS) ?? null, updatedAt: new Date() }).where(eq(toolCall.id, id)).run();

  /** Make the call and log how it ended. `keep`: also store the result, since its agent isn't waiting for it. */
  const run = async (id: string, keep: boolean, call: () => Promise<ToolResult>) => {
    try {
      const result = await call();
      const text = resultText(result);
      const tooBig = keep && Buffer.byteLength(JSON.stringify(result)) > TOOL_LIMITS.resultBytes;
      await settle(id, {
        status: result.isError ? 'failed' : 'done',
        note: keep || result.isError ? text : null,
        result: !keep ? null : tooBig
          ? { isError: result.isError, content: [{ type: 'text', text: `The tool ran, but its result is over ${TOOL_LIMITS.resultBytes / 1_000_000} MB and was not kept.` }] }
          : result,
      });
      return result;
    } catch (error) {
      await settle(id, { status: 'failed', note: error instanceof ToolError ? error.message : 'Something went wrong in AgentSync.' });
      throw error;
    }
  };

  const newRow = (agent: Agent, target: ToolTarget, args: string, waits: boolean): CallRow => {
    const now = new Date();
    return {
      id: crypto.randomUUID(), userId: agent.userId, keyId: agent.keyId, agent: agent.name,
      connectionId: target.row.id, connection: target.row.name, tool: target.tool.name,
      args: waits ? args : args.slice(0, LOG_CHARS), status: waits ? 'waiting' : 'running', result: null, note: null, collected: !waits,
      createdAt: now, updatedAt: now, expiresAt: waits ? new Date(now.getTime() + TOOL_LIMITS.waitingHours * HOUR_MS) : null,
    };
  };

  const waitingNow = (now: Date) => and(eq(toolCall.status, 'waiting'), gt(toolCall.expiresAt, now));

  /** The same call, still waiting or ended without its agent seeing how. */
  const sameCall = (row: CallRow) => and(
    eq(toolCall.keyId, row.keyId), eq(toolCall.connectionId, row.connectionId), eq(toolCall.tool, row.tool), eq(toolCall.args, row.args),
    eq(toolCall.collected, false), or(ne(toolCall.status, 'waiting'), gt(toolCall.expiresAt, row.createdAt)),
  );

  /** Adds a waiting call unless there is the same one or the key has too many. One statement, so racing requests can't both add it. */
  const addWaiting = async (row: CallRow) => {
    const same = db.select({ one: sql`1` }).from(toolCall).where(sameCall(row));
    const waiting = db.select({ count: count() }).from(toolCall).where(and(eq(toolCall.keyId, row.keyId), waitingNow(row.createdAt)));
    const { createdAt, updatedAt, expiresAt } = row;
    const result = await db.run(sql`
      INSERT INTO tool_call (id, user_id, key_id, agent, connection_id, connection, tool, args, status, collected, created_at, updated_at, expires_at)
      SELECT ${row.id}, ${row.userId}, ${row.keyId}, ${row.agent}, ${row.connectionId}, ${row.connection}, ${row.tool}, ${row.args}, 'waiting', 0,
        ${createdAt.getTime()}, ${updatedAt.getTime()}, ${expiresAt!.getTime()}
      WHERE NOT EXISTS ${same} AND ${waiting} < ${TOOL_LIMITS.waiting}`);
    return result.meta.changes === 1;
  };

  return {
    /** Call a tool for an agent, or hold the call if the owner wants to approve it. */
    async call(agent: Agent, connectionName: string, toolName: string, args: Record<string, unknown>): Promise<ToolCall> {
      const target = await connections.target(agent.keyId, connectionName, toolName);
      const json = canonicalJson(args);
      const waits = target.tool.access === 'ask';
      const asked = newRow(agent, target, json, true);
      if (waits && await addWaiting(asked)) return answer(asked);

      // Agents often send a call again once the owner says they approved it. That must not start a second one.
      const same = await db.select().from(toolCall).where(sameCall(asked)).get();
      if (same) {
        // The owner turned approval off for this tool instead of approving the call.
        if (!waits && same.status === 'waiting') await this.decide(agent.userId, same.id, true);
        return this.get(agent.keyId, same.id, 0);
      }
      if (waits) {
        throw new ToolError('TOO_MANY_WAITING', `${TOOL_LIMITS.waiting} of your calls already wait for the account owner at ${origin}/tools. Ask them to decide on those first.`);
      }
      const row = newRow(agent, target, json, false);
      await db.insert(toolCall).values(row).run();
      return { id: row.id, status: 'done', ...await run(row.id, false, () => connections.execute(target, args)) };
    },

    /** One of the agent's calls. While it is open, hold the answer for up to `waitMs`. */
    async get(keyId: string, id: string, waitMs: number): Promise<ToolCall> {
      for (const deadline = Date.now() + waitMs; ;) {
        const row = await db.select().from(toolCall).where(and(eq(toolCall.id, id), eq(toolCall.keyId, keyId))).get();
        if (!row) throw new ToolError('NOT_FOUND', 'This key made no such call.');
        const status = statusOf(row);
        const left = deadline - Date.now();
        if ((status !== 'waiting' && status !== 'running') || left <= 0) return collect(row);
        await new Promise((resolve) => { setTimeout(resolve, Math.min(POLL_MS, left)); });
      }
    },

    /** The owner's view. */
    async list(userId: string): Promise<{ waiting: LoggedCall[]; recent: LoggedCall[] }> {
      const { id, agent, connection, tool, status, args, note, createdAt, updatedAt, expiresAt } = getTableColumns(toolCall);
      const fields = { id, agent, connection, tool, status, note, createdAt, updatedAt, expiresAt };
      const now = new Date();
      const [waiting, recent] = await Promise.all([
        db.select({ ...fields, args }).from(toolCall)
          .where(and(eq(toolCall.userId, userId), waitingNow(now))).orderBy(asc(toolCall.createdAt)).all(),
        db.select({ ...fields, args: sql<string>`substr(${args}, 1, ${LOG_CHARS})` }).from(toolCall)
          .where(and(eq(toolCall.userId, userId), or(ne(toolCall.status, 'waiting'), lt(toolCall.expiresAt, now)))).orderBy(desc(toolCall.createdAt)).limit(RECENT).all(),
      ]);
      const logged = ({ updatedAt: at, expiresAt: until, ...row }: (typeof recent)[number]): LoggedCall =>
        ({ ...row, status: statusOf({ status: row.status, updatedAt: at, expiresAt: until }) });
      return { waiting: waiting.map(logged), recent: recent.map(logged) };
    },

    /** Approve a waiting call and run it, or reject it. `false` if it is no longer waiting. */
    async decide(userId: string, id: string, approve: boolean): Promise<boolean> {
      const now = new Date();
      // Only one of two racing decisions finds it waiting.
      const row = await db.update(toolCall).set({ status: approve ? 'running' : 'rejected', updatedAt: now })
        .where(and(eq(toolCall.id, id), eq(toolCall.userId, userId), waitingNow(now)))
        .returning().get();
      if (!row) return false;
      if (approve) {
        await run(id, true, async () => {
          // The owner may have changed what the key can do since it asked.
          const target = await connections.target(row.keyId, row.connection, row.tool);
          if (target.row.id !== row.connectionId) throw new ToolError('NOT_FOUND', `${row.connection} was replaced after this call was made, so it did not run.`);
          return connections.execute(target, JSON.parse(row.args) as Record<string, unknown>);
        }).catch((error: unknown) => {
          // The log says why.
          if (!(error instanceof ToolError)) throw error;
        });
      }
      return true;
    },

    /** Forget calls older than the log goes back. */
    async purge(now: Date) {
      await db.delete(toolCall).where(lt(toolCall.createdAt, new Date(now.getTime() - TOOL_LIMITS.logDays * 24 * HOUR_MS))).run();
    },
  };
}
