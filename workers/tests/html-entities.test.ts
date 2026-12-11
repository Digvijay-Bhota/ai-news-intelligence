import { describe, it, expect } from 'vitest';
import { decodeHtmlEntities, HTML_NAMED_ENTITIES } from '../src/utils/html-entities';

describe('decodeHtmlEntities', () => {
  it('decodes every supported named entity accurately', () => {
    for (const [name, expected] of HTML_NAMED_ENTITIES.entries()) {
      expect(decodeHtmlEntities(`&${name};`), `&${name};`).toBe(expected);
    }
  });

  it('decodes &nbsp; to a normal ASCII space (U+0020)', () => {
    const decoded = decodeHtmlEntities('AI&nbsp;news&nbsp;brief');
    expect(decoded).toBe('AI news brief');
    expect(decoded).not.toContain('\u00a0');
  });

  it('decodes common decimal and hex numeric entities', () => {
    expect(decodeHtmlEntities('OpenAI&#8217;s &amp; Apple&#x2019;s deal &#8211; 2026 &#X2014; update'))
      .toBe('OpenAI’s & Apple’s deal – 2026 — update');
    expect(decodeHtmlEntities('Caf&#233; &#xE9; &#x00E9; &#000233; &#x1F600;'))
      .toBe('Café é é é 😀');
  });

  it('retains allowed whitespace control code points (tab and newline)', () => {
    expect(decodeHtmlEntities('a&#9;b&#10;c&#x09;d&#x0A;e&#13;f')).toBe('a\tb\nc\td\ne\rf');
  });

  it('leaves unknown named entities untouched (and preserves case distinction)', () => {
    expect(decodeHtmlEntities('&bogus; &notanentity; &foo123;')).toBe('&bogus; &notanentity; &foo123;');
    expect(decodeHtmlEntities('&Unknown; &eAcute; &Nbsp;')).toBe('&Unknown; &eAcute; &Nbsp;');
  });

  it('leaves malformed entities untouched', () => {
    const samples = [
      'AT&T announces partnership',
      '&amp &nbsp &#8217 &#x2019',
      '&#; &#x; &#X; &;',
      '&#12a; &#xZZ; &#-5; &#+5;',
      '&amp ; &foo-bar;',
    ];
    for (const input of samples) {
      expect(decodeHtmlEntities(input)).toBe(input);
    }
  });

  it('leaves invalid code points untouched (0, disallowed controls, surrogates, > 0x10FFFF)', () => {
    const invalid = [
      '&#0;', '&#00;', '&#x0;', '&#x00;',
      '&#1;', '&#7;', '&#8;', '&#11;', '&#12;', '&#27;', '&#31;', '&#x1F;',
      '&#127;', '&#x7F;', '&#128;', '&#159;', '&#x80;', '&#x9F;',
      '&#55296;', '&#57343;', '&#xD800;', '&#xDFFF;',
      '&#1114112;', '&#x110000;', '&#99999999999999999999;',
    ];
    for (const entity of invalid) {
      expect(decodeHtmlEntities(entity), entity).toBe(entity);
    }
  });

  it('decodes in a single pass only (never double-decodes)', () => {
    expect(decodeHtmlEntities('&amp;lt;script&amp;gt;')).toBe('&lt;script&gt;');
    expect(decodeHtmlEntities('&amp;amp; &amp;nbsp; &amp;#8217; &amp;#x2019;'))
      .toBe('&amp; &nbsp; &#8217; &#x2019;');
    expect(decodeHtmlEntities('&&amp;')).toBe('&&');
  });

  it('leaves plain text without entities untouched byte for byte', () => {
    const samples = [
      '',
      'Plain ASCII title with numbers 123 and symbols !@#$%^*()_+-=[]{}|;:\'",.<>/?',
      'AT&T and R&D stay identical when no semicolon terminates an entity',
      'Unicode stays untouched: café — “OpenAI” 😀',
    ];
    for (const input of samples) {
      expect(decodeHtmlEntities(input)).toBe(input);
    }
  });
});
