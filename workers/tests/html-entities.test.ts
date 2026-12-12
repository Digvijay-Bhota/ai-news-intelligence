import { describe, it, expect } from 'vitest';
import {
  decodeArticleTextFields,
  decodeHtmlEntities,
  HTML_NAMED_ENTITIES,
  stripHtml,
} from '../src/utils/html-entities';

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

describe('decodeArticleTextFields', () => {
  it('decodes title and summary entities while leaving ids, urls, raw_content, and input immutable', () => {
    const row = {
      id: 42,
      external_id: 'guid-&amp;-1',
      title: 'OpenAI&#8217;s &#038; Apple&#x2019;s deal &amp; more',
      summary: 'Coverage &#8216;highlights&#8217; &amp; analysis',
      url: 'https://news.example.test/post?a=1&amp;b=2&c=3',
      raw_content: '<item><title>OpenAI&#8217;s</title></item>',
    };
    const snapshot = structuredClone(row);

    const decoded = decodeArticleTextFields(row);
    expect(decoded.title).toBe('OpenAI’s & Apple’s deal & more');
    expect(decoded.summary).toBe('Coverage ‘highlights’ & analysis');
    expect(decoded.id).toBe(42);
    expect(decoded.external_id).toBe('guid-&amp;-1');
    expect(decoded.url).toBe('https://news.example.test/post?a=1&amp;b=2&c=3');
    expect(decoded.raw_content).toBe('<item><title>OpenAI&#8217;s</title></item>');
    expect(row).toEqual(snapshot);
  });

  it('keeps rows without entities byte-identical and leaves AT&T and lone & unchanged', () => {
    const plain = { id: 1, title: 'Plain news title', summary: 'Plain summary text', url: 'https://example.test/1' };
    expect(decodeArticleTextFields(plain)).toBe(plain);
    expect(JSON.stringify(decodeArticleTextFields(plain))).toBe(JSON.stringify(plain));

    const ampersands = { id: 2, title: 'AT&T & Partner', summary: 'Lone & in middle', url: 'https://example.test/2' };
    expect(decodeArticleTextFields(ampersands)).toBe(ampersands);
  });

  it('decodes in a single pass only (&amp;lt; becomes &lt;)', () => {
    const row = { id: 3, title: 'Safe &amp;lt;tag&amp;gt;', summary: '&amp;#8217; &amp;amp;' };
    expect(decodeArticleTextFields(row)).toEqual({
      id: 3,
      title: 'Safe &lt;tag&gt;',
      summary: '&#8217; &amp;',
    });
  });

  it('handles null and missing summary without throwing or adding unexpected properties', () => {
    const withNull = { id: 4, title: 'Apple&#8217;s Update', summary: null as string | null };
    expect(decodeArticleTextFields(withNull)).toEqual({
      id: 4,
      title: 'Apple’s Update',
      summary: null,
    });

    const missingSummary: { id: number; title: string; summary?: string | null } = {
      id: 5,
      title: 'Tech&#038;News',
    };
    const decodedMissing = decodeArticleTextFields(missingSummary);
    expect(decodedMissing).toEqual({ id: 5, title: 'Tech&News' });
    expect('summary' in decodedMissing).toBe(false);
  });

  it('strips HTML tags from summary and title while preserving plain titles and returning empty string when empty-after-strip', () => {
    const row = {
      id: 6,
      title: 'Plain title with a < b comparison',
      summary: '&lt;img src=&quot;https://evil.test/x.jpg&quot;&gt;&lt;p&gt;Clean &lt;b&gt;summary&lt;/b&gt; &#8217;26&lt;/p&gt;&lt;script&gt;alert(1)&lt;/script&gt;',
      url: 'https://example.test/6',
      raw_content: '<item><description>&lt;img src="https://evil.test/x.jpg"&gt;</description></item>',
    };
    expect(decodeArticleTextFields(row)).toEqual({
      id: 6,
      title: 'Plain title with a < b comparison',
      summary: 'Clean summary ’26',
      url: 'https://example.test/6',
      raw_content: '<item><description>&lt;img src="https://evil.test/x.jpg"&gt;</description></item>',
    });

    expect(decodeArticleTextFields({ id: 7, title: 'Keep title', summary: '<img src="https://evil.test/only.jpg">' })).toEqual({
      id: 7,
      title: 'Keep title',
      summary: '',
    });
  });
});

describe('stripHtml', () => {
  it('strips escaped img tags and nested markup while decoding entities once', () => {
    expect(stripHtml('&lt;img src=&quot;https://cdn.example.test/a.jpg&quot; alt=&quot;pic&quot;&gt;Lead summary &amp; more'))
      .toBe('Lead summary & more');
    expect(stripHtml('<div><p><b><i>Nested</i></b> tags</p><p>Second line</p></div>'))
      .toBe('Nested tags Second line');
    expect(stripHtml('<p>See <a href="https://example.test">the report</a>.</p>'))
      .toBe('See the report.');
  });

  it('drops script and style element contents (both raw and escaped)', () => {
    expect(stripHtml('Before<script type="text/javascript">alert("xss")</script>After'))
      .toBe('Before After');
    expect(stripHtml('Before<style>.a > .b { color: red; }</style>After'))
      .toBe('Before After');
    expect(stripHtml('&lt;script&gt;evil()&lt;/script&gt;&lt;style&gt;body{}&lt;/style&gt;Clean'))
      .toBe('Clean');
  });

  it('keeps plain comparisons like "a < b" unchanged and never decodes twice', () => {
    expect(stripHtml('a < b')).toBe('a < b');
    expect(stripHtml('a &lt; b')).toBe('a < b');
    expect(stripHtml('x < 5 and y > 3')).toBe('x < 5 and y > 3');
    expect(stripHtml('&amp;lt;img src=&quot;x&quot;&amp;gt;')).toBe('&lt;img src="x"&gt;');
  });

  it('collapses whitespace, trims, returns empty when empty-after-strip, and keeps plain titles unchanged', () => {
    expect(stripHtml('  <p>Hello\n\t   world</p>  ')).toBe('Hello world');
    expect(stripHtml('<img src="https://cdn.example.test/a.jpg">')).toBe('');
    expect(stripHtml('&lt;div&gt;&lt;script&gt;x()&lt;/script&gt;&lt;/div&gt;')).toBe('');
    expect(stripHtml('OpenAI’s & Apple’s deal')).toBe('OpenAI’s & Apple’s deal');
  });
});
