import { trackAgents } from '@databuddy/sdk/agents';
import { waitUntil } from 'cloudflare:workers';
import handler, { createServerEntry } from '@tanstack/react-start/server-entry';
import { api } from './api';
import { toolCallsService } from './connections/calls';
import { SIGN_IN_CALLBACK } from './connections/service';
import type { Env } from './env';
import { spacesRoute } from './spaces/routing';
import { spacesService } from './spaces/service';
import { skillsService } from './skills/service';

// Durable Object classes must be exported from the Worker's main module.
export { SpaceHub } from './spaces/hub';

/**
 * Outgoing requests one scheduled run may spend on Skills update checks. A Worker invocation may make
 * 50 on the Free plan; the rest is headroom. Each run checks the Skills not checked for about a day,
 * as many as fit, every 10 minutes.
 */
const SKILLS_REQUEST_BUDGET = 40;
/** Expired Spaces one scheduled run may purge: each costs a few R2 and D1 calls. */
const SPACES_PURGE_BUDGET = 10;

const isApiPath = (pathname: string) =>
  pathname === '/rpc' ||
  pathname.startsWith('/rpc/') ||
  pathname === '/login' ||
  pathname.startsWith('/login/') ||
  pathname === '/callback' ||
  pathname === '/logout' ||
  pathname === '/api/auth/get-session' ||
  pathname === '/api/tools' ||
  pathname.startsWith('/api/tools/') ||
  pathname.startsWith('/api/tool-calls/') ||
  pathname === SIGN_IN_CALLBACK ||
  pathname === '/llms.txt' ||
  /^\/docs\/[a-z-]+\.md$/.test(pathname);

/**
 * The public pages whose agent visits are recorded: the landing page and the docs (also as `.md`). An
 * allowlist, because the path is sent to Databuddy: a Share Link's token is a secret, and app and API paths
 * hold private ids.
 */
const TRACKED_PATH = /^\/(?:docs(?:\/[a-z-]+(?:\.md)?)?\/?)?$/;

/** `request` as Databuddy may see it: without a `Referer`, which can name a Share Link the agent came from. */
function withoutReferer(request: Request) {
  const headers = new Headers(request.headers);
  headers.delete('Referer');
  return new Request(request.url, { method: request.method, headers });
}

const app = createServerEntry({
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    // Crawlers like GPTBot and ClaudeBot never run JavaScript, so they are recorded here.
    if (TRACKED_PATH.test(pathname)) {
      waitUntil(trackAgents(withoutReferer(request), { websiteId: (env as Env).DATABUDDY_WEBSITE_ID }));
    }

    if (isApiPath(pathname) || spacesRoute(pathname, request.headers.get('Accept')) === 'api') {
      const response = Promise.resolve(api.fetch(request, env as Env));
      // A tool call goes on, and is logged, when whoever asked for it hangs up.
      waitUntil(response);
      return response;
    }

    return handler.fetch(request);
  },
});

// TanStack's createServerEntry returns only `{ fetch }`, so the cron handler sits beside it.
export default {
  ...app,
  scheduled: ((_controller, env, ctx) => {
    ctx.waitUntil(skillsService(env).checkStale(SKILLS_REQUEST_BUDGET).then(({ checked, stale }) => {
      if (stale) console.log(`[skills] checked ${checked} of ${stale} stale Skills for updates`);
    }).catch((error: unknown) => console.error('[skills] update check failed:', error)));
    ctx.waitUntil(spacesService(env).purge(new Date(), SPACES_PURGE_BUDGET).then((purged) => {
      if (purged) console.log(`[spaces] purged ${purged} expired Spaces`);
    }).catch((error: unknown) => console.error('[spaces] purge failed:', error)));
    ctx.waitUntil(toolCallsService(env).purge(new Date()).catch((error: unknown) => console.error('[tools] purge failed:', error)));
  }) satisfies ExportedHandlerScheduledHandler<Env>,
};
