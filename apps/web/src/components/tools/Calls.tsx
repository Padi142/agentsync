import type { LoggedCall } from '@agentsync/contract';
import { isDefinedError, safe } from '@orpc/client';
import { useRouter } from '@tanstack/react-router';
import { useState } from 'react';
import { rpc } from '../../rpc';
import { Ago } from '../Time';

/** Arguments indented for reading. The log may have cut them off, and then they are shown as they are. */
function readable(args: string) {
  try {
    return JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    return `${args}…`;
  }
}

/** A call that needs the owner: which agent wants to run what, with everything it would send. */
function WaitingCall({ call }: { call: LoggedCall }) {
  const router = useRouter();
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const decide = async (decision: 'approve' | 'reject') => {
    if (busy) return;
    setBusy(decision);
    setProblem(null);
    const [error] = await safe(rpc.toolCalls.decide({ callId: call.id, approve: decision === 'approve' }));
    // Decided in another tab, or expired: reloading the list shows how it ended.
    if (error && !isDefinedError(error)) setProblem('That failed. Reload the page to see whether it ran.');
    await router.invalidate();
    setBusy(null);
  };
  return (
    <li className="tl-waiting">
      <span className="row-title">
        <strong>{call.connection}/{call.tool}</strong>
        <span>{call.agent} · <Ago date={call.createdAt} /></span>
      </span>
      {call.args === '{}' ? null : <pre tabIndex={0} aria-label="Arguments">{readable(call.args)}</pre>}
      <div className="tl-bulk">
        <button type="button" className="button small" disabled={!!busy} onClick={() => decide('approve')}>{busy === 'approve' ? 'Running…' : 'Approve'}</button>
        <button type="button" className="button secondary small" disabled={!!busy} onClick={() => decide('reject')}>Reject</button>
      </div>
      {problem ? <p className="status-line appear" data-tone="error" role="alert">{problem}</p> : null}
    </li>
  );
}

export function WaitingCalls({ calls }: { calls: LoggedCall[] }) {
  return (
    <section className="tl-section" aria-labelledby="waiting-calls">
      <h2 id="waiting-calls">Waiting for you</h2>
      <ul className="rows">{calls.map((call) => <WaitingCall key={call.id} call={call} />)}</ul>
    </section>
  );
}

const STATUS: Record<LoggedCall['status'], string> = {
  waiting: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed', rejected: 'Rejected', expired: 'Expired',
};

/** The log of what agents called. A row opens to what was sent and what came of it. */
export function RecentCalls({ calls }: { calls: LoggedCall[] }) {
  return (
    <section className="tl-section" aria-labelledby="recent-calls">
      <h2 id="recent-calls">Recent calls</h2>
      <ul className="rows">
        {calls.map((call) => (
          <li key={call.id} className="tl-row">
            <details>
              <summary>
                <span className="row-title">
                  <strong>{call.connection}/{call.tool}</strong>
                  <span>
                    {call.agent} · <Ago date={call.createdAt} />
                    {call.status === 'done' ? null : <> · <span className="tl-status" data-status={call.status}>{STATUS[call.status]}</span></>}
                  </span>
                </span>
              </summary>
              <div className="tl-body">
                <pre tabIndex={0} aria-label="Arguments">{readable(call.args)}</pre>
                {call.note ? <pre tabIndex={0} aria-label="Result">{call.note}</pre> : null}
              </div>
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}
