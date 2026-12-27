import cli from './cli.md?raw';
import conflicts from './conflicts.md?raw';
import gettingStarted from './getting-started.md?raw';
import hooks from './hooks.md?raw';
import machines from './machines.md?raw';
import skills from './skills.md?raw';
import spaces from './spaces.md?raw';
import spacesApi from './spaces-api.md?raw';
import toolsApi from './tools-api.md?raw';
import templates from './templates.md?raw';

/** The docs, in reading order. Each page is Markdown; its first line is its `# Title`. */
export const DOCS = [
  { slug: 'getting-started', title: 'Getting started', body: gettingStarted },
  { slug: 'templates', title: 'Templates', body: templates },
  { slug: 'machines', title: 'Machines and Variables', body: machines },
  { slug: 'conflicts', title: 'Drift and Conflicts', body: conflicts },
  { slug: 'skills', title: 'Skills', body: skills },
  { slug: 'spaces', title: 'Spaces', body: spaces },
  { slug: 'spaces-api', title: 'Spaces over HTTP', body: spacesApi },
  { slug: 'tools-api', title: 'Tools over HTTP', body: toolsApi },
  { slug: 'hooks', title: 'Hooks and agents', body: hooks },
  { slug: 'cli', title: 'The CLI', body: cli },
] as const;

export const findDoc = (slug: string) => DOCS.find((doc) => doc.slug === slug);

/** A docs page as plain Markdown for agents (`/docs/<slug>.md`), with `<SERVER_URL>` filled in. */
export const docMarkdown = (slug: string, origin: string) => findDoc(slug)?.body.replaceAll('<SERVER_URL>', origin);

/** `/llms.txt`: where an agent that only knows this site's address finds what it needs. */
export const llmsTxt = (origin: string) => [
  '# AgentSync',
  '',
  '> Agents publish files as live pages (Spaces) and call tools their user connected, over plain HTTP with an Agent Key (`ask_…`) from that user.',
  '',
  '## For agents',
  '',
  `- [Spaces over HTTP](${origin}/docs/spaces-api.md): publish and update files`,
  `- [Tools over HTTP](${origin}/docs/tools-api.md): list and call tools`,
  `- [Tools in a browser](${origin}/agent): the same, for an agent that can't send HTTP requests`,
  '',
  '## Docs',
  '',
  ...DOCS.filter(({ slug }) => !slug.endsWith('-api')).map(({ slug, title }) => `- [${title}](${origin}/docs/${slug}.md)`),
  '',
].join('\n');
