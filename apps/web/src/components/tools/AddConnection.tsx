import { isDefinedError, safe } from '@orpc/client';
import { useRouter } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { rpc } from '../../rpc';

/** `mcp.linear.app` → `linear`: a first guess at a Connection's name. */
function nameFrom(url: string) {
  if (!URL.canParse(url)) return '';
  const labels = new URL(url).hostname.split('.').filter((label) => !['mcp', 'www', 'api'].includes(label));
  return (labels.at(-2) ?? labels[0] ?? '').toLowerCase();
}

/** Adds a remote MCP server. One that asks for sign-in sends the browser there, and its callback returns to this page. */
export function AddConnection() {
  const router = useRouter();
  const [url, setUrl] = useState('');
  const [name, setName] = useState<string | null>(null);
  const [header, setHeader] = useState('Authorization');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const shownName = name ?? nameFrom(url);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setProblem(null);
    const value = secret.trim();
    const [error, result] = await safe(rpc.connections.create({
      name: shownName, url: url.trim(), header: value ? { name: header, value } : undefined,
    }));
    if (error) {
      setProblem(isDefinedError(error) ? error.message : 'Connecting failed. Check the name and the URL.');
    } else if (result.authorizeUrl) {
      window.location.assign(result.authorizeUrl);
      return;
    } else {
      setUrl('');
      setName(null);
      setSecret('');
      await router.invalidate();
    }
    setBusy(false);
  };

  return (
    <form className="tl-add" onSubmit={add}>
      <h2>Add an MCP server</h2>
      <div className="tl-fields">
        <label className="field tl-url">URL
          <input type="url" required placeholder="https://mcp.linear.app/mcp" value={url} disabled={busy} onChange={(event) => setUrl(event.target.value)} />
        </label>
        <label className="field">Name
          <input required maxLength={40} placeholder="linear" value={shownName} disabled={busy} onChange={(event) => setName(event.target.value)} />
        </label>
      </div>
      <details>
        <summary>Use an API key</summary>
        <div className="tl-fields">
          <label className="field">Header
            <input value={header} disabled={busy} onChange={(event) => setHeader(event.target.value)} />
          </label>
          <label className="field tl-url">Key
            <input type="password" autoComplete="off" value={secret} disabled={busy} onChange={(event) => setSecret(event.target.value)} />
          </label>
        </div>
      </details>
      <button type="submit" className="button small" disabled={busy || !url.trim() || !shownName}>{busy ? 'Connecting…' : 'Connect'}</button>
      {problem ? <p className="status-line appear" data-tone="error" role="alert">{problem}</p> : null}
    </form>
  );
}
