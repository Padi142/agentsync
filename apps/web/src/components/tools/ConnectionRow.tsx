import type { AgentKey, Connection, ToolAccess } from '@agentsync/contract';
import { ORPCError } from '@orpc/client';
import { useRouter } from '@tanstack/react-router';
import { useOptimistic, useState, useTransition, type FormEvent } from 'react';
import { rpc } from '../../rpc';

const ACCESS: [ToolAccess, string][] = [['off', 'Off'], ['ask', 'Ask me'], ['on', 'Allowed']];

/** A Connection: which agents may use it, what they may do with each tool, and signing in again when the server wants it. */
export function ConnectionRow({ connection, keys }: { connection: Connection; keys: AgentKey[] }) {
  const router = useRouter();
  const [busy, startTransition] = useTransition();
  const [problem, setProblem] = useState<string | null>(null);
  const [newKey, setNewKey] = useState('');
  // A control shows its new state at once, and falls back to the saved one if saving fails.
  const [shown, show] = useOptimistic(connection, (current, change: Partial<Connection>) => ({ ...current, ...change }));
  const { id, name, tools, keyIds, status, header } = shown;
  const signedOut = status === 'signed_out';

  const run = (work: () => Promise<unknown>, change: Partial<Connection> = {}) => startTransition(async () => {
    show(change);
    setProblem(null);
    try {
      await work();
    } catch (error) {
      setProblem(error instanceof ORPCError && error.defined ? error.message : 'That failed. Please try again.');
    }
    await router.invalidate();
  });
  // Only the changed tools are sent, so a page left open elsewhere can't undo newer choices.
  const setAccess = (some: Connection['tools'], accessOf: (tool: Connection['tools'][number]) => ToolAccess) => {
    const access = Object.fromEntries(some.map((tool) => [tool.name, accessOf(tool)]));
    run(() => rpc.connections.update({ connectionId: id, access }), { tools: tools.map((tool) => (some.includes(tool) ? { ...tool, access: accessOf(tool) } : tool)) });
  };
  const toggleKey = (key: string) => {
    const next = keyIds.includes(key) ? keyIds.filter((other) => other !== key) : [...keyIds, key];
    run(() => rpc.connections.update({ connectionId: id, keyIds: next }), { keyIds: next });
  };
  const refresh = (key?: string) => run(async () => {
    const { authorizeUrl } = await rpc.connections.refresh({ connectionId: id, key });
    setNewKey('');
    if (authorizeUrl) window.location.assign(authorizeUrl);
  });
  const replaceKey = (event: FormEvent) => {
    event.preventDefault();
    refresh(newKey.trim());
  };
  const remove = () => {
    if (window.confirm(`Remove ${name}? Agents lose its tools at once.`)) run(() => rpc.connections.remove({ connectionId: id }));
  };

  const available = tools.filter((tool) => tool.access !== 'off').length;
  const agents = keys.filter((key) => keyIds.includes(key.id)).map((key) => key.name);
  return (
    <li className="tl-row">
      <details>
        <summary>
          <span className="row-title">
            <strong>{name}</strong>
            <span>
              {signedOut ? <span className="tl-status" data-status="failed">{header ? 'Key refused' : 'Signed out'}</span> : `${available} of ${tools.length} tools`}
              {' · '}{agents.length ? agents.join(', ') : 'No agents'}
            </span>
          </span>
        </summary>
        <div className="tl-body">
          {keys.length ? (
            <fieldset>
              <legend>Agents</legend>
              {keys.map((key) => (
                <label key={key.id} className="tl-check">
                  <input type="checkbox" className="sk-checkbox" checked={keyIds.includes(key.id)} onChange={() => toggleKey(key.id)} />
                  <span>{key.name}</span>
                </label>
              ))}
            </fieldset>
          ) : null}
          {tools.length ? (
            <fieldset>
              <legend>Tools</legend>
              <div className="tl-bulk">
                <button type="button" className="button secondary small" title="Allow tools that only read, ask for the rest" onClick={() => setAccess(tools, (tool) => (tool.readOnly ? 'on' : 'ask'))}>Allow read-only</button>
                <button type="button" className="button secondary small" onClick={() => setAccess(tools, () => 'off')}>Turn all off</button>
              </div>
              {tools.map((tool) => (
                <div key={tool.name} className="tl-tool" title={tool.description}>
                  <span>
                    {tool.name}
                    {tool.readOnly ? null : <span className="tl-writes"> can make changes</span>}
                  </span>
                  <select className="select small" aria-label={tool.name} value={tool.access}
                    onChange={({ target }) => setAccess([tool], () => target.value as ToolAccess)}>
                    {ACCESS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </div>
              ))}
            </fieldset>
          ) : null}
          {header ? (
            <form className="tl-new-key" onSubmit={replaceKey}>
              <input type="password" autoComplete="off" aria-label={`New ${header} key`} placeholder="New API key" value={newKey} disabled={busy}
                onChange={(event) => setNewKey(event.target.value)} />
              <button type="submit" className="button secondary small" disabled={busy || !newKey.trim()}>Replace key</button>
            </form>
          ) : null}
          <div className="tl-bulk">
            <button type="button" className={signedOut && !header ? 'button small' : 'button secondary small'} disabled={busy} onClick={() => refresh()}>
              {signedOut && !header ? 'Sign in' : 'Refresh tools'}
            </button>
            <button type="button" className="button danger small" disabled={busy} onClick={remove}>Remove</button>
          </div>
        </div>
      </details>
      {problem ? <p className="status-line appear" data-tone="error" role="alert">{problem}</p> : null}
    </li>
  );
}
