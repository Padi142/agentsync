import { diffComm } from 'node-diff3';

type Row = { sign: ' ' | '-' | '+'; line: string } | { folded: number };

/** Unchanged lines shown around each change; longer unchanged runs are folded. */
const CONTEXT = 3;

/** The lines of `text`: none when it's empty, as an absent side of a diff is. */
const linesOf = (text: string) => (text ? text.split('\n') : []);

/** A line diff from `before` to `after`: removed lines, then added lines, between unchanged ones. */
export function Diff({ before, after }: { before: string; after: string }) {
  if (before === after) return <p className="no-changes">No changes.</p>;
  const regions = diffComm(linesOf(before), linesOf(after));
  const rows = regions.flatMap((region, i): Row[] => {
    if (!region.common) {
      return [
        ...region.buffer1.map((line) => ({ sign: '-' as const, line })),
        ...region.buffer2.map((line) => ({ sign: '+' as const, line })),
      ];
    }
    const lines = region.common;
    const head = i === 0 ? 0 : CONTEXT;
    const tail = i === regions.length - 1 ? 0 : CONTEXT;
    const unchanged = (line: string) => ({ sign: ' ' as const, line });
    if (lines.length <= head + tail + 1) return lines.map(unchanged);
    return [
      ...lines.slice(0, head).map(unchanged),
      { folded: lines.length - head - tail },
      ...lines.slice(lines.length - tail).map(unchanged),
    ];
  });
  return (
    <pre className="diff">
      {rows.map((row, i) => 'folded' in row
        ? <div key={i} className="folded">⋯ {row.folded} unchanged lines</div>
        : (
          <div key={i} className={row.sign === '-' ? 'removed' : row.sign === '+' ? 'added' : undefined}>
            <span className="diff-sign" aria-hidden="true">{row.sign}</span>
            {row.line || ' '}
          </div>
        ))}
    </pre>
  );
}
