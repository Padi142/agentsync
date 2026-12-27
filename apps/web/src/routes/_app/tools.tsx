import { createFileRoute, Link, useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';
import { z } from 'zod';
import { serverUrl } from '../../commands';
import { CopyBlock } from '../../components/Copy';
import { AddConnection } from '../../components/tools/AddConnection';
import { RecentCalls, WaitingCalls } from '../../components/tools/Calls';
import { ConnectionRow } from '../../components/tools/ConnectionRow';
import { rpc } from '../../rpc';

export const Route = createFileRoute('/_app/tools')({
  validateSearch: z.object({ signIn: z.literal('failed').optional().catch(undefined) }),
  loader: async () => {
    const [connections, keys, calls] = await Promise.all([rpc.connections.list(), rpc.agentKeys.list(), rpc.toolCalls.list()]);
    return { connections, keys, calls };
  },
  component: Tools,
});

/** What to tell an agent that already has its Agent Key, so it finds the tools. */
const agentPrompt = () =>
  [
    'You can use my tools through AgentSync, with the Agent Key you already have.',
    `Over HTTP: ${serverUrl()}/docs/tools-api.md`,
    `If you can't send HTTP requests, use your browser: ${serverUrl()}/agent`,
    'When a call waits for my approval, tell me.',
  ].join('\n');

function Tools() {
  const { connections, keys, calls } = Route.useLoaderData();
  const { signIn } = Route.useSearch();
  const router = useRouter();
  // The owner comes back here from their agent's chat to approve what it just asked for.
  useEffect(() => {
    const reload = () => void router.invalidate();
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [router]);
  return (
    <div className="page">
      <header className="page-head"><h1>Tools</h1></header>
      {signIn ? <p className="callout error tl-callout" role="alert">Signing in failed. Please try again.</p> : null}
      {calls.waiting.length ? <WaitingCalls calls={calls.waiting} /> : null}
      {connections.length ? (
        <ul className="rows" aria-label="Connections">
          {connections.map((connection) => <ConnectionRow key={connection.id} connection={connection} keys={keys} />)}
        </ul>
      ) : null}
      <AddConnection />
      {connections.some((connection) => connection.keyIds.length) ? (
        <CopyBlock text={agentPrompt()} label="Prompt for the agent" title="Tell your agent" />
      ) : null}
      {connections.length && !keys.length ? (
        <p className="status-line">Make an Agent Key on the <Link to="/spaces" hash="agent-keys">Spaces page</Link> to let an agent use these.</p>
      ) : null}
      {calls.recent.length ? <RecentCalls calls={calls.recent} /> : null}
    </div>
  );
}
