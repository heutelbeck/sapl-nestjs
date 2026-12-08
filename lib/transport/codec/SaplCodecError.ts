/**
 * The reasons a payload is refused, or a wire object has no form. The words
 * are the reasons the test vectors of the wire formats state.
 */
export type RefusalReason =
  | 'malformed'
  | 'invalid number'
  | 'member twice'
  | 'too deep'
  | 'secrets not an object'
  | 'too many subscriptions'
  | 'blank id'
  | 'duplicate id'
  | 'unpaired surrogate'
  | 'no wire form';

const ERROR_MESSAGES: Readonly<Record<RefusalReason, string>> = {
  malformed: 'The payload is not a payload of the expected kind.',
  'invalid number': 'A number is malformed or out of range.',
  'member twice': 'An object has a member twice.',
  'too deep': 'Arrays and objects are nested too deeply.',
  'secrets not an object': 'The secrets of an authorization subscription must be an object.',
  'too many subscriptions': 'The multi-subscription has too many subscriptions.',
  'blank id': 'A subscription id must not be empty or blank.',
  'duplicate id': 'A subscription id is used twice.',
  'unpaired surrogate': 'A text holds an unpaired surrogate, which UTF-8 cannot carry.',
  'no wire form': 'A value is neither JSON nor undefined nor an error and has no form on the wire.',
};

/**
 * Why a payload is not the wire object it should be, or why a wire object has
 * no form on the wire.
 */
export class SaplCodecError extends Error {
  constructor(readonly reason: RefusalReason) {
    super(ERROR_MESSAGES[reason]);
    this.name = 'SaplCodecError';
  }
}
