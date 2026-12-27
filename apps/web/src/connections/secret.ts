import type { OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens } from '@modelcontextprotocol/client';
import type { Env } from '../env';

/** What a Connection needs to act as the user: a fixed header, or its OAuth client, tokens and sign-in in progress. */
export interface ConnectionSecret {
  header?: { name: string; value: string };
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  discovery?: OAuthDiscoveryState;
  verifier?: string;
  /** The OAuth `state` of the sign-in in progress. Its callback must bring it back. */
  state?: string;
}

/**
 * The AES key for Connection secrets, derived from `WORKOS_COOKIE_PASSWORD` so there is no second Worker secret to
 * manage. Changing that password signs users out of the dashboard, and their Connections need a sign-in or key again.
 */
async function sealingKey(env: Pick<Env, 'WORKOS_COOKIE_PASSWORD'>) {
  const encoder = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', encoder.encode(env.WORKOS_COOKIE_PASSWORD), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: encoder.encode('agentsync connection secret v1') },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

/** `secret` encrypted for the `connection` row `connectionId`; it can't be opened as another row's. */
export async function sealSecret(env: Env, connectionId: string, secret: ConnectionSecret) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(connectionId) },
    await sealingKey(env), new TextEncoder().encode(JSON.stringify(secret)),
  );
  return `${Buffer.from(iv).toString('base64')}.${Buffer.from(sealed).toString('base64')}`;
}

/** Opens what `sealSecret` made. Empty if it can't be, because the key changed: the Connection then counts as signed out. */
export async function openSecret(env: Env, connectionId: string, sealed: string): Promise<ConnectionSecret> {
  const [iv = '', data = ''] = sealed.split('.');
  try {
    const opened = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: Buffer.from(iv, 'base64'), additionalData: new TextEncoder().encode(connectionId) },
      await sealingKey(env), Buffer.from(data, 'base64'),
    );
    return JSON.parse(new TextDecoder().decode(opened)) as ConnectionSecret;
  } catch {
    console.error(`[connections] The credentials of ${connectionId} can't be read. Did WORKOS_COOKIE_PASSWORD change?`);
    return {};
  }
}
