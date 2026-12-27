import { TOOL_LIMITS, TOOL_ROUTES, type ToolCall, type ToolDetail, type ToolList } from '@agentsync/contract';
import { createFileRoute } from '@tanstack/react-router';
import { useRef, useState, type FormEvent } from 'react';
import { resultText } from '../tool-result';

/**
 * The tool routes as a page, for an agent that has a browser but can't send HTTP requests. It needs no account:
 * the agent types its Agent Key, which stays in this tab's memory and goes only into the `Authorization` header.
 */
export const Route = createFileRoute('/agent')({ component: AgentPage });

/** The JSON an AgentSync tool route answers with, or an `Error` with the message it gave. */
async function request<T>(key: string, path: string, body?: string): Promise<T> {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    // The owner may be signed in here too. These routes take only the key.
    credentials: 'omit',
    headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body,
  });
  const answer: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error((answer as { error?: { message?: string } } | null)?.error?.message ?? `The request failed with status ${response.status}.`);
  }
  return answer as T;
}

/** Arguments to start from: the tool's required ones, empty. */
function starter({ inputSchema }: ToolDetail) {
  const required = Array.isArray(inputSchema.required) ? inputSchema.required.map(String) : [];
  return JSON.stringify(Object.fromEntries(required.map((name) => [name, ''])), null, 2);
}

const HEADINGS = { running: 'Running', rejected: 'Rejected', expired: 'Expired', failed: 'The call failed' };

function Answer({ call }: { call: ToolCall }) {
  if (call.status === 'done') {
    return <><h2>{call.isError ? 'The tool failed' : 'Result'}</h2><pre>{resultText(call)}</pre></>;
  }
  if (call.status === 'waiting') {
    return <><h2>Waiting for approval</h2><p>Ask the account owner to approve this call at <a href={call.approveUrl}>{call.approveUrl}</a>. Keep this page open: the result appears here.</p></>;
  }
  return <><h2>{HEADINGS[call.status]}</h2><p>{call.message}</p></>;
}

function AgentPage() {
  const [key, setKey] = useState('');
  const [connections, setConnections] = useState<ToolList['connections'] | null>(null);
  const [path, setPath] = useState('');
  const [tool, setTool] = useState<ToolDetail | null>(null);
  const [args, setArgs] = useState('{}');
  const [answer, setAnswer] = useState<ToolCall | null>(null);
  /** The call the page follows. Choosing another tool or running again stops following it. */
  const followed = useRef('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await work();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
    setBusy(false);
  };

  const open = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => setConnections((await request<ToolList>(key.trim(), TOOL_ROUTES.tools)).connections));
  };
  const choose = (chosen: string) => {
    setPath(chosen);
    setTool(null);
    setAnswer(null);
    followed.current = '';
    if (!chosen) return;
    void run(async () => {
      const detail = await request<ToolDetail>(key.trim(), chosen);
      setTool(detail);
      setArgs(starter(detail));
    });
  };
  const call = (event: FormEvent) => {
    event.preventDefault();
    setAnswer(null);
    followed.current = '';
    void run(async () => {
      const made = await request<ToolCall>(key.trim(), path, args);
      setAnswer(made);
      if (made.status === 'waiting' || made.status === 'running') void follow(made.id);
    });
  };
  /** Shows how a call that waits for the owner ends, as soon as it does. */
  const follow = async (id: string) => {
    followed.current = id;
    while (followed.current === id) {
      try {
        const now = await request<ToolCall>(key.trim(), `${TOOL_ROUTES.call(id)}?wait=${TOOL_LIMITS.waitSeconds}`);
        if (followed.current !== id) return;
        setAnswer(now);
        if (now.status !== 'waiting' && now.status !== 'running') return;
      } catch (error) {
        if (followed.current === id) setProblem(error instanceof Error ? error.message : String(error));
        return;
      }
    }
  };

  return (
    <div className="page tl-agent">
      <h1>Use tools</h1>
      {connections ? (
        <div className="field">
          {/* Not wrapped in its label: the options would become part of its name, which agents look it up by. */}
          <label htmlFor="agent-tool">Tool</label>
          <select id="agent-tool" className="select" disabled={busy} defaultValue="" onChange={(event) => choose(event.target.value)}>
            <option value="">Choose a tool</option>
            {connections.map((connection) => (
              <optgroup key={connection.name} label={connection.status === 'signed_out' ? `${connection.name} (signed out)` : connection.name}>
                {connection.tools.map(({ name }) => <option key={name} value={TOOL_ROUTES.tool(connection.name, name)}>{name}</option>)}
              </optgroup>
            ))}
          </select>
        </div>
      ) : (
        <form className="tl-key" onSubmit={open}>
          <label className="field">Agent Key
            <input type="password" autoComplete="off" required placeholder="ask_…" value={key} onChange={(event) => setKey(event.target.value)} />
          </label>
          <button type="submit" className="button" disabled={busy || !key.trim()}>Open</button>
        </form>
      )}
      {connections?.every((connection) => !connection.tools.length) ? <p>This key has no tools yet. Its owner gives it some on the Tools page.</p> : null}
      {tool ? (
        <form className="tl-call" onSubmit={call}>
          <p className="tl-description">{tool.description}</p>
          {tool.needsApproval ? <p>The account owner approves each call of this tool.</p> : null}
          <details><summary>Input schema</summary><pre>{JSON.stringify(tool.inputSchema, null, 2)}</pre></details>
          <label className="field">Arguments (JSON)
            <textarea rows={8} spellCheck={false} value={args} disabled={busy} onChange={(event) => setArgs(event.target.value)} />
          </label>
          <button type="submit" className="button" disabled={busy}>{busy ? 'Running…' : `Run ${tool.name}`}</button>
        </form>
      ) : null}
      {problem ? <p className="callout error" role="alert">{problem}</p> : null}
      <section aria-label="Result" aria-live="polite">
        {answer ? <Answer call={answer} /> : null}
      </section>
    </div>
  );
}
