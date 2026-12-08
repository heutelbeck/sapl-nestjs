import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AuthorizationDecision, AuthorizationSubscription, Decision } from '../../lib/types';

/**
 * The test vectors of the wire formats, shared with the Java and the Rust
 * engine. The case files under `cases/` are copies of the files next to the
 * tests of `sapl-api-codecs` in the SAPL policy engine. A case is a heading
 * line `=== ...`, the document, a line `---`, and the expectation.
 * Placeholders such as `<U+00E9>` and `<500 times [>` are replaced in
 * documents and in expectations.
 */
export interface WireCase {
  /** The file and the line of the heading. */
  readonly origin: string;
  readonly heading: string;
  readonly document: string;
  readonly expectation: string;
}

/** The marker an error value is compared as. Messages of error values are not part of the vectors. */
const ANY_ERROR = Object.freeze({ anyError: true });

/** The message of the error value that the word `error` stands for in a decision. */
const ERROR_MESSAGE = 'Boom.';

const HEADING = '=== ';
const SEPARATOR = '---';

/** A subscription with every part present, as the readers of the codecs return it. */
export type ReadSubscription = Required<AuthorizationSubscription>;

export function casesIn(fileName: string): WireCase[] {
  const lines = readFileSync(resolve(__dirname, 'cases', fileName), 'utf8').split('\n');
  const cases: WireCase[] = [];
  let index = lines.findIndex((line) => line.startsWith(HEADING));
  while (index >= 0 && index < lines.length) {
    const heading = index;
    index++;
    const body: string[] = [];
    while (index < lines.length && !lines[index].startsWith(HEADING)) {
      body.push(lines[index++]);
    }
    const separator = body.indexOf(SEPARATOR) < 0 ? body.length : body.indexOf(SEPARATOR);
    cases.push({
      origin: `${fileName}:${heading + 1}`,
      heading: lines[heading].substring(HEADING.length),
      document: withPlaceholdersReplaced(joined(body.slice(0, separator))),
      expectation: withPlaceholdersReplaced(joined(body.slice(separator + 1))),
    });
  }
  return cases;
}

/** The bytes of a document in hexadecimal, with comments from `//` to the end of the line. */
export function bytesOfHex(document: string): Buffer {
  const bytes: number[] = [];
  for (const line of document.split('\n')) {
    const code = line.split('//')[0].trim();
    if (code.length > 0) {
      for (const hex of code.split(/\s+/)) {
        bytes.push(Number.parseInt(hex, 16));
      }
    }
  }
  return Buffer.from(bytes);
}

export function hexOf(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(' ');
}

/** The value of a notation: JSON, or one of the words `undefined` and `error`. */
export function valueOf(notation: string): unknown {
  if (notation === 'undefined') {
    return undefined;
  }
  if (notation === 'error') {
    return ANY_ERROR;
  }
  return JSON.parse(notation);
}

/** The value with every error in it compared as any error. */
export function withAnyError(value: unknown): unknown {
  if (value instanceof Error) {
    return ANY_ERROR;
  }
  if (Array.isArray(value)) {
    return value.map(withAnyError);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, withAnyError(member)]));
  }
  return value;
}

/** The text after `key:` in the line of the text that starts with the key, if there is one. */
function field(text: string, key: string): string | undefined {
  const line = text.split('\n').find((candidate) => candidate.startsWith(`${key}:`));
  return line === undefined ? undefined : line.substring(key.length + 1).trim();
}

/**
 * The bytes of a form an expectation states: the hexadecimal bytes after
 * `label:` and on the indented lines that follow, if there is one.
 */
export function form(expectation: string, label: string): Buffer | undefined {
  const lines = expectation.split('\n');
  const first = lines.findIndex((line) => line.startsWith(`${label}:`));
  if (first < 0) {
    return undefined;
  }
  const hex = [lines[first].substring(label.length + 1)];
  for (let next = first + 1; next < lines.length && lines[next].startsWith(' '); next++) {
    hex.push(lines[next]);
  }
  return bytesOfHex(hex.join('\n'));
}

/** The reason a case expects its payload to be refused for, if it expects a refusal. */
export function refusalOf(vector: WireCase): string | undefined {
  return field(vector.expectation, 'refused');
}

/** The subscription a case expects. */
export function subscriptionOf(vector: WireCase): ReadSubscription {
  const part = (name: string): unknown => valueOf(required(field(vector.expectation, name), vector, name));
  return {
    subject: part('subject'),
    action: part('action'),
    resource: part('resource'),
    environment: part('environment'),
    secrets: part('secrets'),
  };
}

/** The subscription ids a case expects, in their order. */
export function idsOf(vector: WireCase): string[] {
  return valueOf(required(field(vector.expectation, 'ids'), vector, 'ids')) as string[];
}

/** The decision a case of `decisions.cases` describes, without empty obligations and advice. */
export function decisionOf(vector: WireCase): AuthorizationDecision {
  const decision: AuthorizationDecision = {
    decision: required(field(vector.document, 'decision'), vector, 'decision') as Decision,
  };
  const obligations = field(vector.document, 'obligations');
  if (obligations !== undefined && obligations !== '[]') {
    decision.obligations = JSON.parse(obligations) as unknown[];
  }
  const advice = field(vector.document, 'advice');
  if (advice !== undefined && advice !== '[]') {
    decision.advice = JSON.parse(advice) as unknown[];
  }
  const resource = field(vector.document, 'resource');
  if (resource !== undefined) {
    decision.resource = resource === 'error' ? new Error(ERROR_MESSAGE) : valueOf(resource);
  }
  return decision;
}

/**
 * Whether a case states a fraction with trailing zeros, such as `2.50`. The
 * engines hold that notation. A JavaScript number does not, so the client
 * writes `2.5` and its bytes differ from the stated form.
 */
export function statesNotationNoNumberHolds(vector: WireCase): boolean {
  const decimals = vector.document.match(/\d+\.\d+/g) ?? [];
  return decimals.some((decimal) => decimal.endsWith('0') && !Number.isInteger(Number(decimal)));
}

function required(value: string | undefined, vector: WireCase, name: string): string {
  if (value === undefined) {
    throw new Error(`${vector.origin} states no ${name}.`);
  }
  return value;
}

/** The lines without the empty ones at their end, joined by line feeds. */
function joined(lines: string[]): string {
  let length = lines.length;
  while (length > 0 && lines[length - 1].length === 0) {
    length--;
  }
  return lines.slice(0, length).join('\n');
}

function withPlaceholdersReplaced(written: string): string {
  return written.replace(/<([^>]*)>/g, (_match, inside: string) => {
    if (inside.startsWith('U+')) {
      return String.fromCodePoint(Number.parseInt(inside.substring(2), 16));
    }
    const times = inside.indexOf(' times ');
    return inside.substring(times + ' times '.length).repeat(Number.parseInt(inside.substring(0, times), 10));
  });
}
