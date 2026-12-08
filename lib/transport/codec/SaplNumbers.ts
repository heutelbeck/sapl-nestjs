import { SaplCodecError } from './SaplCodecError';

/**
 * The numbers of the SAPL value model on the wire: a decimal of at most
 * {@link MAX_DIGITS} digits whose decimal point is shifted by at most
 * {@link MAX_SCALE} places. Its value is `unscaled * 10^-scale`.
 * <p>
 * The application holds numbers as JavaScript numbers. A number that is read
 * is checked against the value model and then becomes the JavaScript number
 * that `JSON.parse` gives for its text, so both transports deliver the same
 * numbers. A number that is written is the shortest text that reads back as
 * the same JavaScript number, as `JSON.stringify` writes it. A `bigint` is
 * written exactly.
 */
export interface Decimal {
  readonly unscaled: bigint;
  readonly scale: number;
}

/** The most digits of a number. */
const MAX_DIGITS = 1000;

/** The largest magnitude of the scale of a number. */
export const MAX_SCALE = 1000;

/** The longest text of a number. A longer text is refused before it is parsed. */
const MAX_NUMBER_LENGTH = MAX_DIGITS + 10;

/** The longest exponent that is parsed. A longer one is beyond every scale the value model holds. */
const MAX_EXPONENT_DIGITS = 6;

const NUMBER_TEXT = /^([+-]?)([0-9]*)(?:\.([0-9]*))?(?:[eE]([+-]?)([0-9]+))?$/;

const TEN = 10n;

/**
 * The decimal a text denotes, as it is written.
 *
 * @returns the decimal, or null if the text is no decimal number or too long
 */
function parseDecimal(text: string): Decimal | null {
  if (text.length > MAX_NUMBER_LENGTH) {
    return null;
  }
  const match = NUMBER_TEXT.exec(text);
  if (match === null) {
    return null;
  }
  const [, sign, whole, fraction = '', exponentSign = '', exponentDigits = '0'] = match;
  const digits = whole + fraction;
  if (digits.length === 0 || exponentDigits.length > MAX_EXPONENT_DIGITS) {
    return null;
  }
  const exponent = Number(exponentSign + exponentDigits);
  return { unscaled: BigInt(sign === '-' ? `-${digits}` : digits), scale: fraction.length - exponent };
}

/**
 * Fits a decimal to the limits of the value model without changing its value.
 *
 * @returns a decimal of the same value within the limits, or null if the value
 * has no such representation
 */
function fitted(decimal: Decimal): Decimal | null {
  const digits = digitsOf(decimal.unscaled);
  if (isWithinLimits(digits.length, decimal.scale)) {
    return decimal;
  }
  if (decimal.unscaled === 0n) {
    return { unscaled: 0n, scale: 0 };
  }
  const trailingZeros = digits.length - digits.replace(/0+$/, '').length;
  const precision = digits.length - trailingZeros;
  const scale = decimal.scale - trailingZeros;
  const shortest = decimal.unscaled / TEN ** BigInt(trailingZeros);
  if (scale < -MAX_SCALE) {
    // Raising the scale to the limit appends this many zeros.
    const appended = -MAX_SCALE - scale;
    if (precision + appended > MAX_DIGITS) {
      return null;
    }
    return { unscaled: shortest * TEN ** BigInt(appended), scale: -MAX_SCALE };
  }
  return isWithinLimits(precision, scale) ? { unscaled: shortest, scale } : null;
}

/**
 * The decimal of a number as the application holds it.
 *
 * @throws SaplCodecError if the number is not finite or beyond the value model
 */
export function decimalOf(value: number | bigint): Decimal {
  const written = typeof value === 'bigint' ? { unscaled: value, scale: 0 } : parseDecimal(String(value));
  const decimal = written === null ? null : fitted(written);
  if (decimal === null) {
    throw new SaplCodecError('invalid number');
  }
  return decimal;
}

/**
 * The JavaScript number of a decimal that was read.
 *
 * @throws SaplCodecError if the value model does not hold the decimal
 */
export function numberOf(decimal: Decimal): number {
  if (fitted(decimal) === null) {
    throw new SaplCodecError('invalid number');
  }
  return decimal.scale === 0 ? Number(decimal.unscaled) : Number(`${decimal.unscaled}e${-decimal.scale}`);
}

/**
 * The JavaScript number of a number that was read as text.
 *
 * @throws SaplCodecError if the text is no number of the value model
 */
export function numberOfText(text: string): number {
  const decimal = parseDecimal(text);
  if (decimal === null) {
    throw new SaplCodecError('invalid number');
  }
  return numberOf(decimal);
}

/**
 * The text of a number in plain notation, or in scientific notation if the
 * plain notation is too long to be read.
 *
 * @throws SaplCodecError if the number is not finite or beyond the value model
 */
export function textOf(value: number | bigint): string {
  const { unscaled, scale } = decimalOf(value);
  const sign = unscaled < 0n ? '-' : '';
  const digits = digitsOf(unscaled);
  const plain = sign + plainDigits(digits, scale);
  if (plain.length <= MAX_NUMBER_LENGTH) {
    return plain;
  }
  return `${sign}${digits}E${-scale}`;
}

function plainDigits(digits: string, scale: number): string {
  if (scale <= 0) {
    return digits === '0' ? digits : digits + '0'.repeat(-scale);
  }
  if (digits.length > scale) {
    return `${digits.substring(0, digits.length - scale)}.${digits.substring(digits.length - scale)}`;
  }
  return `0.${'0'.repeat(scale - digits.length)}${digits}`;
}

function digitsOf(unscaled: bigint): string {
  return (unscaled < 0n ? -unscaled : unscaled).toString();
}

function isWithinLimits(precision: number, scale: number): boolean {
  return Math.abs(scale) <= MAX_SCALE && precision <= MAX_DIGITS;
}
