import { act, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { routeTree as RouteTree } from '../src/routeTree.gen';

/**
 * A stand-in for `@tanstack/react-router` that renders a route's real component with
 * whatever loader data and params a test sets, so a test can switch them between renders.
 */
export const routeMocks = {
  loaderData: undefined as unknown,
  params: {} as Record<string, string>,
  navigate: async (_options: unknown) => {},
  invalidate: async () => {},
  module: {
    createFileRoute: () => (options: object) => ({
      options,
      useLoaderData: () => routeMocks.loaderData,
      useParams: () => routeMocks.params,
    }),
    useBlocker: () => {},
    useNavigate: () => (options: unknown) => routeMocks.navigate(options),
    useRouter: () => ({ invalidate: () => routeMocks.invalidate() }),
    useRouteContext: () => ({ openConflicts: 0 }),
    Link: ({ children }: { children: ReactNode }) => <a href="#">{children}</a>,
  },
};

/**
 * Render the real routes at `path`, signed in as whoever the test's mocked `rpc.session` returns. The
 * router is imported here, not above, so tests that mock it can still use `routeMocks`.
 */
export async function openRoute(routeTree: typeof RouteTree, path: string) {
  const { createMemoryHistory, createRouter, RouterProvider } = await import('@tanstack/react-router');
  const router = createRouter({ routeTree, context: { user: null }, history: createMemoryHistory({ initialEntries: [path] }) });
  await act(async () => { render(<RouterProvider router={router} />); });
  await act(() => router.load());
  return router;
}
