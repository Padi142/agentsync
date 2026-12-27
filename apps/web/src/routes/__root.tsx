import type { User } from '@agentsync/contract';
import {
  createRootRouteWithContext,
  HeadContent,
  Link,
  Outlet,
  Scripts,
  useRouterState,
} from '@tanstack/react-router';
import { useEffect, useRef, type ReactNode } from 'react';
import { clearProfile } from '@databuddy/sdk';
import { Analytics, useIdentify } from '../analytics';
import { BrandMark, GitHubMark, Icon } from '../components/Icon';
import { SignInButton } from '../components/SignIn';
import { ErrorPage } from '../components/ErrorPage';
import { rpc } from '../rpc';
import appCss from '../styles.css?url';
import favicon from '../favicon.svg?url';

export interface RouterContext {
  user: User | null;
}

/**
 * The signed-in user, fetched once per page load. Signing out reloads the page, and an
 * expired session makes RPC calls fail with `UNAUTHORIZED`, which the error page handles.
 */
let session: Promise<User | null> | undefined;

export const Route = createRootRouteWithContext<RouterContext>()({
  // Every route loads in the browser, where same-origin RPC calls carry the session cookie.
  ssr: false,
  // Runs on every navigation, which keeps the open Conflicts count current.
  beforeLoad: async ({ location }) => {
    // A Share Link and the agents' page need no account, so they never wait on (or fail with) the session.
    if (location.pathname.startsWith('/s/') || location.pathname === '/agent') return { user: null, openConflicts: 0 };
    const user = await (session ??= rpc.session().catch((error: unknown) => {
      session = undefined; // Ask again next time.
      throw error;
    }));
    return { user, openConflicts: user ? (await rpc.conflicts.list()).length : 0 };
  },
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content' },
      // The topbar's white; the app has no dark theme.
      { name: 'theme-color', content: '#ffffff' },
      { title: 'AgentSync' },
    ],
    links: [
      { rel: 'stylesheet', href: appCss },
      { rel: 'icon', type: 'image/svg+xml', href: favicon },
      // Pages render in the browser, so an agent that only fetches the HTML needs somewhere else to look.
      { rel: 'alternate', type: 'text/plain', title: 'For agents', href: '/llms.txt' },
    ],
  }),
  shellComponent: DocumentShell,
  component: Layout,
  // The session is not known yet, or could not be fetched: keep the frame, without its nav.
  pendingComponent: () => (
    <Frame>
      <div className="loading-bar delayed" aria-hidden="true" />
      <p className="visually-hidden" role="status">Loading</p>
    </Frame>
  ),
  errorComponent: (props) => <Frame><ErrorPage {...props} /></Frame>,
});

function Frame({ children }: { children: ReactNode }) {
  return (
    <>
      <header className="topbar">
        <Brand />
        <div className="topbar-end"><GitHubLink /></div>
      </header>
      <main>{children}</main>
    </>
  );
}

const Brand = () => (
  <Link className="brand" to="/" aria-label="AgentSync">
    <BrandMark />
    <span>AgentSync</span>
  </Link>
);

function GitHubLink() {
  return (
    <a className="github-link" href="https://github.com/Padi142/agentsync" target="_blank" rel="noopener noreferrer"
      aria-label="AgentSync on GitHub (opens in a new tab)" title="AgentSync on GitHub">
      <GitHubMark />
      <span>GitHub</span>
    </a>
  );
}

function Layout() {
  const { user, openConflicts } = Route.useRouteContext();
  useIdentify(user);
  const loading = useRouterState({ select: (state) => state.status === 'pending' });
  const path = useRouterState({ select: (state) => state.location.pathname });
  // The landing page's `returnTo` (set when a signed-out visit was sent there) applies here too.
  const returnTo = useRouterState({ select: (state) => state.location.search.returnTo });
  // On a phone the nav scrolls: keep the current page's item in view.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const active = nav.current?.querySelector('.active')?.getBoundingClientRect();
    if (!nav.current || !active) return;
    const frame = nav.current.getBoundingClientRect();
    nav.current.scrollLeft += active.left - frame.left - (frame.width - active.width) / 2;
  }, [path, user]);
  // A Share Link's viewer is public and fills the window, without the app's chrome.
  if (path.startsWith('/s/')) return <main><Outlet /></main>;
  // An agent has nothing to do with the rest of the app, least of all its sign-in button.
  if (path === '/agent') return <Frame><Outlet /></Frame>;
  return (
    <>
      {loading ? <div className="loading-bar" aria-hidden="true" /> : null}
      <header className="topbar">
        <Brand />
        <nav className="nav" aria-label="Main" ref={nav}>
          {user ? (
            <>
              <Link to="/" activeOptions={{ exact: true }}
                className={isTemplatePath(path) ? 'active' : undefined}>Template</Link>
              <Link to="/machines">Machines</Link>
              <Link to="/skills">Skills</Link>
              <Link to="/spaces">Spaces</Link>
              <Link to="/tools">Tools</Link>
            </>
          ) : null}
          <Link to="/docs">Docs</Link>
        </nav>
        <div className="topbar-end">
          <GitHubLink />
          {user ? (
            <>
              {/* On the Template's own views, its Conflicts tab shows the count. */}
              {openConflicts && !isTemplatePath(path) ? (
                <Link className="conflict-pill" to="/conflicts">
                  <span className="count">{openConflicts}</span>
                  {openConflicts === 1 ? 'Conflict' : 'Conflicts'}
                </Link>
              ) : null}
              {/* The email stays behind a click, so it isn't on every screenshot or shared screen. */}
              <button type="button" className="icon-button" popoverTarget="account-menu" aria-label="Account">
                <Icon name="user" />
              </button>
              <div id="account-menu" className="account-menu" popover="auto">
                <p className="account-label">Signed in as</p>
                <p className="account-email">{user.email}</p>
                <form action="/logout" method="post" onSubmit={clearProfile}>
                  <button className="button secondary small" type="submit">Sign out</button>
                </form>
              </div>
            </>
          ) : (
            <SignInButton className="button small" returnTo={returnTo} />
          )}
        </div>
      </header>
      <main aria-busy={loading}>
        <Outlet />
      </main>
    </>
  );
}

/** History and Conflicts are views of the Template, so its nav item stays lit on them. */
const isTemplatePath = (path: string) => path === '/' || path.startsWith('/history') || path.startsWith('/conflicts');

function DocumentShell({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Analytics />
        <Scripts />
      </body>
    </html>
  );
}
