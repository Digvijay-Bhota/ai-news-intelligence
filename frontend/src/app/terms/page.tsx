import React from 'react';
import Link from '../../components/Link';
import { InfoPage, InfoSection, ExternalLink, listClass } from '../../components/InfoPage';
import { ISSUES_URL } from '../../lib/site';

export const metadata = {
  title: 'Terms - AI News Intelligence',
  description: 'Plain-language terms for using AI News Intelligence.',
};

const linkClass = 'text-accent underline underline-offset-2 hover:no-underline';

export default function TermsPage() {
  return (
    <InfoPage title="Terms" intro="Plain-language notes on using this site.">
      <InfoSection title="What the site is">
        <ul className={listClass}>
          <li>An independent, free, open-source project that links to technology news. It is not a news publisher.</li>
          <li>
            It can be wrong, incomplete, out of date or unavailable at any time. AI briefs in particular can misstate what
            the articles say (see <Link href="/about" className={linkClass}>About</Link>). Do not rely on it for
            decisions; read the original articles.
          </li>
          <li>Features may change or be removed without notice.</li>
        </ul>
      </InfoSection>

      <InfoSection title="Publishers' content">
        <ul className={listClass}>
          <li>
            Headlines, summaries and images come from the publishers&apos; public RSS feeds and belong to them. The site
            shows them as the feeds provide them and links each article to the publisher&apos;s page.
          </li>
          <li>
            Publishers or anyone else who wants content corrected or removed can open an issue on{' '}
            <ExternalLink href={ISSUES_URL}>GitHub</ExternalLink>.
          </li>
        </ul>
      </InfoSection>

      <InfoSection title="Using the site">
        <ul className={listClass}>
          <li>Requests are rate limited. Do not try to overload the site or get around its limits.</li>
          <li>
            Discussion posts are public. Post only what you have the right to share; no abuse, spam or personal details
            about others. Posts can be reported, and reported posts can be hidden.
          </li>
        </ul>
      </InfoSection>

      <InfoSection title="Contact">
        <p>
          Questions, corrections and takedown requests: <ExternalLink href={ISSUES_URL}>GitHub issues</ExternalLink>.
          How data is handled: <Link href="/privacy" className={linkClass}>Privacy</Link>.
        </p>
      </InfoSection>
    </InfoPage>
  );
}
