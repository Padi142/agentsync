import { createColors } from 'picocolors';

/**
 * The CLI's small palette: green for success, yellow for attention, red
 * for failure. Every state is also said in words, so text stays complete without color or
 * Unicode; `glyphs: false` drops the status symbols too.
 */
export function palette(color: boolean, glyphs: boolean) {
  const c = createColors(color);
  const mark = (symbol: string, paint: (text: string) => string) => (text: string) =>
    glyphs ? `${paint(symbol)} ${text}` : text;
  return {
    ok: mark('✓', c.green),
    attention: mark('!', c.yellow),
    green: c.green,
    yellow: c.yellow,
    red: c.red,
    bold: c.bold,
  };
}

export type Palette = ReturnType<typeof palette>;

export const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
