import { describe, expect, it } from 'vitest';
import { approvedImageHostsForSource } from '../src/utils/image-hosts';
import { validateArticleImageUrl } from '../src/utils/image-policy';

describe('approvedImageHostsForSource', () => {
  it('approves exactly platform.theverge.com for the canonical "The Verge" source', () => {
    expect(approvedImageHostsForSource('The Verge')).toEqual(['platform.theverge.com']);
  });

  it('approves exactly the publisher-owned host of each newer source', () => {
    expect(approvedImageHostsForSource('The Next Web')).toEqual(['media.thenextweb.com']);
    expect(approvedImageHostsForSource('SiliconANGLE')).toEqual(['images.siliconangle.com']);
    expect(approvedImageHostsForSource('The Decoder')).toEqual(['the-decoder.com']);
  });

  it('keeps each newer source to its own host (no sibling, parent or www host)', () => {
    const next = approvedImageHostsForSource('The Next Web');
    const angle = approvedImageHostsForSource('SiliconANGLE');
    const decoder = approvedImageHostsForSource('The Decoder');
    expect(validateArticleImageUrl('https://media.thenextweb.com/2026/12/a.avif', { allowedHosts: next })).not.toBeNull();
    expect(validateArticleImageUrl('https://thenextweb.com/a.jpg', { allowedHosts: next })).toBeNull();
    expect(validateArticleImageUrl('https://images.siliconangle.com/a.png', { allowedHosts: angle })).not.toBeNull();
    expect(validateArticleImageUrl('https://siliconangle.com/a.png', { allowedHosts: angle })).toBeNull();
    expect(validateArticleImageUrl('https://the-decoder.com/wp-content/uploads/a.jpg', { allowedHosts: decoder })).not.toBeNull();
    expect(validateArticleImageUrl('https://www.the-decoder.com/a.jpg', { allowedHosts: decoder })).toBeNull();
    expect(validateArticleImageUrl('https://media.thenextweb.com/a.jpg', { allowedHosts: decoder })).toBeNull();
  });

  it.each([
    'TechCrunch',
    'Ars Technica',
    'Unknown Source',
    '',
    'the verge',
    'THE VERGE',
    ' The Verge',
    'The Verge ',
    'TheVerge',
    'theverge.com',
    '__proto__',
    'constructor',
    'hasOwnProperty',
    'toString',
  ])('gives no hosts to %j', (name) => {
    expect(approvedImageHostsForSource(name)).toEqual([]);
  });

  it('gives no hosts to missing or non-string names', () => {
    expect(approvedImageHostsForSource(null)).toEqual([]);
    expect(approvedImageHostsForSource(undefined)).toEqual([]);
    expect(approvedImageHostsForSource(42 as unknown as string)).toEqual([]);
  });

  it('returns frozen lists that callers cannot widen', () => {
    const verge = approvedImageHostsForSource('The Verge') as string[];
    const none = approvedImageHostsForSource('TechCrunch') as string[];
    expect(Object.isFrozen(verge)).toBe(true);
    expect(Object.isFrozen(none)).toBe(true);
    expect(() => verge.push('evil.example')).toThrow(TypeError);
    expect(() => none.push('platform.theverge.com')).toThrow(TypeError);
    expect(approvedImageHostsForSource('The Verge')).toEqual(['platform.theverge.com']);
    expect(approvedImageHostsForSource('TechCrunch')).toEqual([]);
  });

  it('does not broaden to wildcards, parent, sibling or sub-domains', () => {
    const allowedHosts = approvedImageHostsForSource('The Verge');
    expect(allowedHosts.some(host => host.includes('*'))).toBe(false);
    expect(validateArticleImageUrl('https://platform.theverge.com/a.jpg', { allowedHosts })).toBe('https://platform.theverge.com/a.jpg');
    for (const host of ['theverge.com', 'www.theverge.com', 'cdn.platform.theverge.com', 'platform.theverge.com.evil.example', 'cdn.vox-cdn.com']) {
      expect(validateArticleImageUrl(`https://${host}/a.jpg`, { allowedHosts })).toBeNull();
    }
  });
});
