import { spaceContentTypeForExtension, spaceExtensionOf } from '@agentsync/contract';

/**
 * Content types of Space files: what to store when an upload names none, which are text
 * (for the Markdown digest), and which are safe to show inline from `/s/<token>/raw/*`.
 */

const GENERIC = 'application/octet-stream';
/** `type/subtype` with optional parameters, as an upload's `Content-Type` must be to be kept. */
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(?:\s*;.*)?$/;

/** The `type/subtype` part of a content type, lowercased. */
export const mimeEssence = (contentType: string) => contentType.split(';')[0].trim().toLowerCase();

export { spaceExtensionOf as extensionOf };

/**
 * What to store for an upload. A known extension decides, so `.html` is always served as HTML (an
 * attachment) and `.png` as an image whatever the upload claims; otherwise the declared `Content-Type`,
 * unless missing or malformed.
 */
export function contentTypeFor(path: string, declared: string | null | undefined): string {
  const known = spaceContentTypeForExtension(path);
  if (known) return known;
  const type = declared?.trim().toLowerCase();
  return type && type.length <= 255 && MIME.test(type) ? type : GENERIC;
}

const TEXT_APPLICATION = new Set([
  'application/json', 'application/xml', 'application/javascript', 'application/yaml', 'application/toml', 'application/x-sh',
]);

/** Whether a file of this type reads as text. */
export function isTextType(contentType: string) {
  const essence = mimeEssence(contentType);
  return essence.startsWith('text/') || TEXT_APPLICATION.has(essence) || essence.endsWith('+json');
}

/**
 * Types a browser shows without running anything: served inline from the raw route. Everything else,
 * HTML and SVG included, is served as an attachment (and every raw response gets a sandbox CSP).
 */
const INERT = new Set([
  'text/plain', 'text/markdown', 'text/csv', 'text/tab-separated-values', 'text/css', 'text/javascript', 'text/yaml',
  'application/json', 'application/javascript', 'application/wasm',
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/bmp',
  'font/woff', 'font/woff2', 'font/ttf', 'font/otf',
  'audio/mpeg', 'audio/wav', 'audio/ogg', 'video/mp4', 'video/webm',
]);

export const isInertType = (contentType: string) => INERT.has(mimeEssence(contentType));
