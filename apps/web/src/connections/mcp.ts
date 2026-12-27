import {
  Client, StreamableHTTPClientTransport, UnauthorizedError, type OAuthClientProvider, type StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import type { StoredTool } from '../db/schema';
import type { ConnectionSecret } from './secret';

const CONNECT_TIMEOUT_MS = 20_000;
/** Some tools work for a while (a search, a build); an agent's own HTTP client rarely waits longer than this. */
const CALL_TIMEOUT_MS = 90_000;

/** The MCP server wants the user to sign in. `authorizeUrl` is where, if the server offers OAuth sign-in. */
export class SignInNeeded extends Error {
  constructor(readonly authorizeUrl: string | null) { super('The MCP server needs a sign-in.'); }
}

/** One remote MCP server and the credentials to use it with. */
export interface McpServer {
  url: string;
  /** Changed in place as sign-in proceeds and tokens refresh. */
  secret: ConnectionSecret;
  /** Whether it uses an API key (`secret.header`) and so never offers a sign-in. */
  usesKey: boolean;
  /** Where the server's sign-in returns to. */
  redirectUrl: string;
  /** Where the tokens are kept, once the Connection is stored. */
  store?: TokenStore;
}

/** Keeps two requests from refreshing the same tokens at once: a refresh token often works only once. */
export interface TokenStore {
  /** Waits for its turn to refresh with `refreshToken`. If another request already did, answers with the tokens it got. */
  claimRefresh(refreshToken: string): Promise<StoredOAuthTokens | null>;
  /** Called when tokens change, before they are used, with a claimed refresh still held. Ends the claim. */
  save(): Promise<void>;
  /** Ends a claim that got no tokens. */
  releaseRefresh(): Promise<void>;
}

/** The SDK's OAuth storage on top of `server.secret`. `authorizeUrl` is set once it wants the user to sign in. */
function oauthProvider(server: McpServer) {
  const { secret } = server;
  const provider: OAuthClientProvider & { authorizeUrl: string | null } = {
    authorizeUrl: null,
    redirectUrl: server.redirectUrl,
    clientMetadata: {
      client_name: 'AgentSync',
      redirect_uris: [server.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    state: () => (secret.state = crypto.randomUUID()),
    clientInformation: () => secret.client,
    saveClientInformation: (client) => { secret.client = client; },
    tokens: () => secret.tokens,
    saveTokens: async (tokens) => {
      secret.tokens = tokens;
      await server.store?.save();
    },
    redirectToAuthorization: (url) => { provider.authorizeUrl = url.href; },
    saveCodeVerifier: (verifier) => { secret.verifier = verifier; },
    codeVerifier: () => {
      if (!secret.verifier) throw new Error('No sign-in is in progress.');
      return secret.verifier;
    },
    saveDiscoveryState: (state) => { secret.discovery = state; },
    discoveryState: () => secret.discovery,
    invalidateCredentials: (scope) => {
      if (scope === 'all' || scope === 'client') delete secret.client;
      if (scope === 'all' || scope === 'tokens') delete secret.tokens;
      if (scope === 'all' || scope === 'verifier') delete secret.verifier;
      if (scope === 'all' || scope === 'discovery') delete secret.discovery;
    },
  };
  return provider;
}

/** `fetch` for the SDK, which lets only one request at a time refresh the tokens in `store`. The others get what it got. */
const refreshingFetch = (store: TokenStore): typeof fetch => async (input, init) => {
  const refreshToken = init?.body instanceof URLSearchParams && init.body.get('grant_type') === 'refresh_token'
    ? init.body.get('refresh_token') : null;
  if (!refreshToken) return fetch(input, init);
  const tokens = await store.claimRefresh(refreshToken);
  if (tokens) return Response.json(tokens);
  let refreshed = false;
  try {
    const response = await fetch(input, init);
    refreshed = response.ok;
    return response;
  } finally {
    if (!refreshed) await store.releaseRefresh();
  }
};

function transportFor(server: McpServer) {
  const url = new URL(server.url);
  if (server.usesKey) {
    const { header } = server.secret;
    // Its stored key can't be read any more.
    if (!header) throw new SignInNeeded(null);
    return { transport: new StreamableHTTPClientTransport(url, { requestInit: { headers: { [header.name]: header.value } } }), provider: null };
  }
  const provider = oauthProvider(server);
  const transport = new StreamableHTTPClientTransport(url, {
    authProvider: provider, ...(server.store ? { fetch: refreshingFetch(server.store) } : {}),
  });
  return { transport, provider };
}

/**
 * Run `work` on a fresh connection to `server`. Nothing is kept between requests, so a Worker needs no
 * Durable Object for it; a server that keeps state per MCP session won't see it across calls.
 */
async function withClient<T>(server: McpServer, work: (client: Client) => Promise<T>): Promise<T> {
  const { transport, provider } = transportFor(server);
  const client = new Client({ name: 'AgentSync', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
  try {
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    return await work(client);
  } catch (error) {
    if (provider?.authorizeUrl || error instanceof UnauthorizedError) throw new SignInNeeded(provider?.authorizeUrl ?? null);
    throw error;
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * The server's tools. Those in `known` keep their access, unless one that said it only reads no longer does. A new
 * one starts `on` if it says it only reads, and otherwise asks.
 */
export function readTools(server: McpServer, known: readonly StoredTool[]): Promise<StoredTool[]> {
  const before = new Map(known.map((tool) => [tool.name, tool]));
  return withClient(server, async (client) => {
    const { tools } = await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS });
    return tools.map((tool) => {
      const readOnly = tool.annotations?.readOnlyHint === true;
      const old = before.get(tool.name);
      const keeps = old && !(old.access === 'on' && old.readOnly && !readOnly);
      return {
        name: tool.name,
        description: tool.description ?? tool.title ?? '',
        inputSchema: tool.inputSchema,
        readOnly,
        access: keeps ? old.access : readOnly ? 'on' : 'ask',
      };
    });
  });
}

export function callTool(server: McpServer, name: string, args: Record<string, unknown>) {
  return withClient(server, (client) => client.callTool({ name, arguments: args }, { timeout: CALL_TIMEOUT_MS }));
}

/** Finish a sign-in with the query its callback received, whose `state` the caller has checked. Fills `server.secret.tokens`. */
export async function finishSignIn(server: McpServer, callback: URLSearchParams) {
  await transportFor(server).transport.finishAuth(callback);
  delete server.secret.verifier;
  delete server.secret.state;
}
