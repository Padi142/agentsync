import { createFileRoute, redirect } from '@tanstack/react-router';

/** Every page under here needs a signed-in user. */
export const Route = createFileRoute('/_app')({
  beforeLoad: ({ context, location }) => {
    // The sign-in callback reports failures as `/?authError=…`.
    const search: Record<string, unknown> = location.search;
    // The router parses `?authError=123` as a number, which `/signin` would refuse.
    const authError = typeof search.authError === 'string' ? search.authError : undefined;
    // Come back here after signing in, e.g. to a Conflict linked from the CLI.
    const returnTo = authError || location.pathname === '/' ? undefined : location.href;
    if (!context.user) {
      // The home page shows the landing page in place: the address bar keeps saying `/`.
      const mask = location.pathname === '/' ? { to: '/' } as const : undefined;
      throw redirect({ to: '/signin', search: { authError, returnTo }, mask });
    }
    return { user: context.user };
  },
});
