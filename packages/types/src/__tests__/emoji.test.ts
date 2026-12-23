import { describe, expect, it } from 'vitest';
import { resolveEmoji } from '../emoji.js';

describe('resolveEmoji', () => {
  it('resolves known shortcodes with or without colons', () => {
    expect(resolveEmoji('thumbsup')).toBe('👍');
    expect(resolveEmoji(':thumbsup:')).toBe('👍');
    expect(resolveEmoji(':FIRE:')).toBe('🔥');
  });

  it('returns unknown non-prototype input unchanged', () => {
    expect(resolveEmoji('not_a_shortcode')).toBe('not_a_shortcode');
    expect(resolveEmoji('👍')).toBe('👍');
  });

  it.each(['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty'])(
    'does not resolve inherited Object.prototype key %s',
    (key) => {
      expect(resolveEmoji(key)).toBe(key);
      expect(resolveEmoji(':' + key + ':')).toBe(':' + key + ':');
    },
  );
});
