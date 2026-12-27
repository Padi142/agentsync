import { useEffect, useRef, useState, type ReactNode } from 'react';
import { copyText } from '../copy';
import { Icon } from './Icon';

/** A button that copies `text` and says so for a moment. */
export function CopyButton({ text, label, className = 'copy-button', children }: {
  text: string;
  /** The accessible name, e.g. "Copy install command". Defaults to `children`, or "Copy" without them. */
  label?: string;
  className?: string;
  /** Visible text beside the icon. Without it the button is icon-only. */
  children?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    const ok = await copyText(text);
    setCopied(ok);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  };
  const name = label ?? (children ? undefined : 'Copy');
  return (
    <button type="button" className={className} onClick={copy} aria-label={name === children ? undefined : name}
      title={children ? undefined : name} data-copied={copied || undefined}>
      <Icon name={copied ? 'check' : 'copy'} />
      {children ? <span>{copied ? 'Copied' : children}</span> : null}
      <span className="visually-hidden" role="status">{copied ? 'Copied' : ''}</span>
    </button>
  );
}

/**
 * One shell command. Its `$` prompt is drawn by CSS, so it's never copied or selected. `children`,
 * if given, is shown in place of `command`, e.g. with an editable part; `command` is still what's copied.
 */
export function Command({ command, label, note, children }: {
  command: string;
  label?: string;
  note?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="command">
      <div className="command-line">
        <code aria-label={label}>{children ?? command}</code>
        <CopyButton text={command} label={`Copy ${label ? label.toLowerCase() : 'command'}`} />
      </div>
      {note ? <p className="command-note">{note}</p> : null}
    </div>
  );
}

/** A longer block of text, such as a prompt, with a copy button in its header. */
export function CopyBlock({ text, label, title }: { text: string; label: string; title: ReactNode }) {
  return (
    <figure className="copy-block">
      <figcaption>
        <span>{title}</span>
        <CopyButton text={text} label={`Copy ${label.toLowerCase()}`} className="button small">Copy</CopyButton>
      </figcaption>
      <pre aria-label={label} tabIndex={0}>{text}</pre>
    </figure>
  );
}
