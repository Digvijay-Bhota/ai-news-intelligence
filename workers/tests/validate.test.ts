import { describe, it, expect } from 'vitest';
import { parseBoundedIntParam } from '../src/middleware/validate';
import { BadRequestError } from '../src/utils/errors';

describe('parseBoundedIntParam', () => {
  it('returns defaultValue or undefined when parameter is missing', () => {
    const empty = new URLSearchParams();
    expect(parseBoundedIntParam(empty, 'limit')).toBeUndefined();
    expect(parseBoundedIntParam(empty, 'limit', { defaultValue: 20, min: 1, max: 100 })).toBe(20);
  });

  it('rejects raw +5 (which URLSearchParams decodes to " 5") and literal "+5"', () => {
    const fromRawPlus = new URL('http://localhost/api/v1/feed?limit=+5').searchParams;
    expect(fromRawPlus.get('limit')).toBe(' 5');
    expect(() => parseBoundedIntParam(fromRawPlus, 'limit', { min: 1 })).toThrow(BadRequestError);

    const literalPlus = new URLSearchParams([['limit', '+5']]);
    expect(() => parseBoundedIntParam(literalPlus, 'limit', { min: 1 })).toThrow(BadRequestError);

    const literalSpace = new URLSearchParams([['limit', ' 5']]);
    expect(() => parseBoundedIntParam(literalSpace, 'limit', { min: 1 })).toThrow(BadRequestError);
  });

  it('rejects non-decimal, scientific, negative-zero, empty, and full-width digit strings', () => {
    const invalidInputs = [
      '1e3',
      '0x10',
      '1.0',
      '1.5',
      '-0',
      '',
      '５',
      '１２３',
      '5abc',
      '-5',
    ];

    for (const raw of invalidInputs) {
      const params = new URLSearchParams([['limit', raw]]);
      expect(
        () => parseBoundedIntParam(params, 'limit', { min: 0 }),
        `expected rejection for ${JSON.stringify(raw)}`,
      ).toThrow(BadRequestError);
    }
  });

  it('parses leading-zero decimal digits like "007" as base-10 integer 7', () => {
    const params = new URLSearchParams([['limit', '007']]);
    expect(parseBoundedIntParam(params, 'limit', { min: 1, max: 100 })).toBe(7);
  });

  it('rejects unsafe integers and 400-digit strings unless clamped to max', () => {
    const huge400 = '9'.repeat(400);
    const unsafeInt = '9007199254740993';

    for (const raw of [unsafeInt, huge400]) {
      const params = new URLSearchParams([['offset', raw]]);
      // No max bound -> rejected by Number.isSafeInteger
      expect(() => parseBoundedIntParam(params, 'offset', { min: 0 })).toThrow(BadRequestError);
      // Unclamped max bound -> rejected as exceeding max
      expect(() => parseBoundedIntParam(params, 'offset', { min: 0, max: 50 })).toThrow(BadRequestError);
      // Explicit clampMax -> clamped to max
      expect(parseBoundedIntParam(params, 'offset', { min: 1, max: 100, clampMax: true })).toBe(100);
    }
  });

  it('rejects repeated query parameters', () => {
    for (const query of ['limit=10&limit=20', 'limit=&limit=10', 'limit=5&limit=5']) {
      const params = new URLSearchParams(query);
      expect(() => parseBoundedIntParam(params, 'limit', { min: 1 })).toThrow(BadRequestError);
    }
  });

  it('enforces min bound 0 vs 1 accurately', () => {
    const zero = new URLSearchParams('param=0');
    expect(parseBoundedIntParam(zero, 'param', { min: 0 })).toBe(0);
    expect(() => parseBoundedIntParam(zero, 'param', { min: 1 })).toThrow(BadRequestError);
  });
});
