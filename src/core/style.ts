import { styleText } from 'node:util';

type Format = Parameters<typeof styleText>[0];
/** Colours text for a person at a terminal, and only there. */
export type Paint = (format: Format, text: string) => string;

/** Plain text, for anything that is not a person's terminal. */
export const plain: Paint = (_format, text) => text;

/** Colour only when the stream is a terminal, and NO_COLOR does not say otherwise (Node checks both, and
 * FORCE_COLOR). Never for the ledger's text (glance, open), which agents read and which must be the
 * same for the same request (policy 5.38). */
export function paintFor(stream: NodeJS.WriteStream = process.stdout): Paint {
  return (format, text) => styleText(format, text, { stream });
}

/** --help with its headings coloured and each command's name bold. */
export function paintHelp(text: string, paint: Paint): string {
  return text.split('\n').map(line => {
    // A heading: no indent, no colon, no full stop (the first line is a sentence).
    if (/^[A-Z][^:]*[^.]$/.test(line)) return paint(['bold', 'cyan'], line);
    const command = /^(  wisdom\S*(?: [a-z|]+)*)(.*)$/.exec(line);
    return command ? paint('bold', command[1]!) + command[2] : line;
  }).join('\n');
}
