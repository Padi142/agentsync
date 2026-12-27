import { AGENT_KEY_LIMIT, type AgentKey } from '@agentsync/contract';
import { isDefinedError, safe } from '@orpc/client';
import { useRouter } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { rpc } from '../../rpc';
import { CopyBlock } from '../Copy';
import { Ago } from '../Time';

/** What to paste into an agent so it can use `key`: the key and where its instructions are. */
const agentPrompt = (key: string) =>
  [
    'You can use my AgentSync account.',
    `Agent Key (keep it secret, send it only to ${window.location.origin}): ${key}`,
    `Publish files to my Spaces, live pages anyone with the link can open: ${window.location.origin}/docs/spaces-api.md`,
    `Use the tools I connect for you: ${window.location.origin}/docs/tools-api.md`,
    `If you can't send HTTP requests, use the tools in your browser: ${window.location.origin}/agent`,
    'If a request fails twice the same way, stop and tell me its status code and response body.',
  ].join('\n');

/**
 * The Agent Keys section of the Spaces page: keys for agents that aren't on a Machine (a chat assistant,
 * a hosted bot), which can create and change the account's Spaces over HTTP, and call the tools given to them on
 * the Tools page. A new key is shown once.
 */
export function AgentKeys({ keys }: { keys: AgentKey[] }) {
  const router = useRouter();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [created, setCreated] = useState<{ name: string; key: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy('create');
    setProblem(null);
    const [error, result] = await safe(rpc.agentKeys.create({ name }));
    if (error) {
      setProblem(isDefinedError(error) && error.code === 'KEY_LIMIT'
        ? `You have ${AGENT_KEY_LIMIT} keys, the most an account can have. Revoke one first.`
        : 'Creating the key failed. Please try again.');
    } else {
      setCreated({ name: result.agentKey.name, key: result.key });
      setName('');
      await router.invalidate();
    }
    setBusy(null);
  };

  const revoke = async (key: AgentKey) => {
    if (busy || !window.confirm(`Revoke ${key.name}'s key? It stops working at once. Its Spaces stay.`)) return;
    setBusy(key.id);
    setProblem(null);
    const [error] = await safe(rpc.agentKeys.revoke({ keyId: key.id }));
    if (error && !(isDefinedError(error) && error.code === 'NOT_FOUND')) setProblem('Revoking the key failed. Please try again.');
    await router.invalidate();
    setBusy(null);
  };

  return (
    <section className="section sp-keys" aria-labelledby="agent-keys">
      <div className="section-head">
        <h2 id="agent-keys">Agent Keys</h2>
        <p>For agents that aren't on a Machine.</p>
      </div>
      {created ? (
        <div className="sp-key-created appear">
          <CopyBlock text={agentPrompt(created.key)} label="Prompt with the Agent Key" title={`Give this to ${created.name}. The key is shown only now.`} />
          <button type="button" className="button secondary small" onClick={() => setCreated(null)}>Done</button>
        </div>
      ) : null}
      {keys.length ? (
        <ul className="rows" aria-label="Agent Keys">
          {keys.map((key) => (
            <li key={key.id} className="sp-key-row">
              <span className="row-title">
                <strong>{key.name}</strong>
                <span>{key.lastUsedAt ? <>Used <Ago date={key.lastUsedAt} /></> : 'Never used'}</span>
              </span>
              <button type="button" className="button secondary small" disabled={!!busy} onClick={() => revoke(key)}>
                {busy === key.id ? 'Revoking…' : 'Revoke'}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <form className="sp-key-form" onSubmit={create}>
        <input aria-label="Agent name" placeholder="Agent name, e.g. Hermes" value={name} maxLength={100}
          onChange={(event) => setName(event.target.value)} disabled={!!busy} />
        <button type="submit" className="button small" disabled={!!busy || !name.trim()}>
          {busy === 'create' ? 'Creating…' : 'Create key'}
        </button>
      </form>
      {problem ? <p className="status-line appear" data-tone="error" role="status">{problem}</p> : null}
    </section>
  );
}
