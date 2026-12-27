import { AGENT_KEY_LIMIT, type AgentKey } from '@agentsync/contract';
import { and, asc, eq } from 'drizzle-orm';
import { createDb } from './index';
import { hashSecret } from './machines';
import { agentKey } from './schema';
import type { Env } from '../env';

const fields = { id: agentKey.id, name: agentKey.name, createdAt: agentKey.createdAt, lastUsedAt: agentKey.lastUsedAt };

const newKey = () =>
  `ask_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;

/** The user's Agent Keys, oldest first. */
export function listAgentKeys(env: Pick<Env, 'DB'>, userId: string): Promise<AgentKey[]> {
  return createDb(env).select(fields).from(agentKey).where(eq(agentKey.userId, userId)).orderBy(asc(agentKey.createdAt)).all();
}

/**
 * A new Agent Key, unless the user already has `AGENT_KEY_LIMIT` (`null`), checked in the same statement so
 * racing creates can't pass it. The key is returned here once; only its hash is stored.
 */
export async function createAgentKey(env: Pick<Env, 'DB'>, userId: string, name: string): Promise<{ agentKey: AgentKey; key: string } | null> {
  const key = newKey();
  const created: AgentKey = { id: crypto.randomUUID(), name, createdAt: new Date(), lastUsedAt: null };
  const result = await env.DB.prepare(
    `INSERT INTO agent_key (id, user_id, name, token_hash, created_at, last_used_at)
     SELECT ?1, ?2, ?3, ?4, ?5, NULL WHERE (SELECT count(*) FROM agent_key WHERE user_id = ?2) < ?6`,
  ).bind(created.id, userId, name, await hashSecret(key), created.createdAt.getTime(), AGENT_KEY_LIMIT).run();
  return result.meta.changes === 1 ? { agentKey: created, key } : null;
}

/** Delete one of the user's Agent Keys. `false` if there was none. */
export async function revokeAgentKey(env: Pick<Env, 'DB'>, userId: string, keyId: string) {
  const result = await createDb(env).delete(agentKey).where(and(eq(agentKey.id, keyId), eq(agentKey.userId, userId))).run();
  return result.meta.changes > 0;
}

/** The key, by id and name, and the user it acts for, recording that it was used, or `null` for an unknown or revoked key. */
export async function authenticateAgentKey(env: Pick<Env, 'DB'>, key: string): Promise<{ keyId: string; name: string; userId: string } | null> {
  const row = await env.DB.prepare('UPDATE agent_key SET last_used_at = ? WHERE token_hash = ? RETURNING id, name, user_id')
    .bind(Date.now(), await hashSecret(key)).first<{ id: string; name: string; user_id: string }>();
  return row ? { keyId: row.id, name: row.name, userId: row.user_id } : null;
}
