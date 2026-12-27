import type { ToolResult } from '@agentsync/contract';

/** A tool result as text: its text parts as they are, anything else as JSON. */
export const resultText = ({ content }: ToolResult) =>
  content.map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : JSON.stringify(part, null, 2))).join('\n\n');
