// @vitest-environment jsdom
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openRoute } from './route-mocks';

// The real router and routes, signed out.
vi.mock('../src/rpc', () => ({ rpc: { session: vi.fn(async () => null) } }));
const { routeTree } = await import('../src/routeTree.gen');

const open = (path: string) => openRoute(routeTree, path);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Where the sign-in dialogs (the topbar's and the landing page's) send someone who picks Google. */
const googleLinks = async () =>
  (await screen.findAllByRole('link', { name: 'Continue with Google', hidden: true })).map((link) => link.getAttribute('href'));

describe('signing in from a link', () => {
  it('sends a signed-out user to sign in and back to the Conflict they opened', async () => {
    const router = await open('/conflicts/c1');
    expect(router.state.location.pathname).toBe('/signin');
    expect(await googleLinks()).toEqual(Array(2).fill('/login?provider=google&returnTo=%2Fconflicts%2Fc1'));
  });

  it('signs in plainly from the home page, whose address stays `/`', async () => {
    const router = await open('/');
    expect(router.history.location.href).toBe('/');
    expect(await googleLinks()).toEqual(Array(2).fill('/login?provider=google'));
  });

  it('still shows the page when `authError` parses as something other than text', async () => {
    await open('/?authError=123');
    expect(await googleLinks()).toHaveLength(2);
  });
});

it.each(['2026', 'true', 'null'])('opens a shared file named %s, which the router parses as JSON', async (path) => {
  vi.stubGlobal('WebSocket', class { close() {} });
  const now = new Date(0).toISOString();
  const token = 'a'.repeat(32);
  const file = (name: string) => ({ path: name, size: 1, contentType: 'application/pdf', sha256: '0'.repeat(64), updatedAt: now });
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
    id: 'space-1', title: 'Report', summary: null, status: 'active', expiresAt: null, shareUrl: `https://agentsync.test/s/${token}`,
    totalBytes: 2, files: [file('a.pdf'), file(path)], createdAt: now, updatedAt: now,
  })));
  await open(`/s/${token}?file=${path}`);
  expect((await screen.findByRole('button', { name: path, current: 'page' })).title).toBe(path);
});
