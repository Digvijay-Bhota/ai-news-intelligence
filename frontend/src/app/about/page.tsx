import React from 'react';
import Link from '../../components/Link';
import { InfoPage, InfoSection, ExternalLink, listClass } from '../../components/InfoPage';
import { REPO_URL, ISSUES_URL } from '../../lib/site';

export const metadata = {
  title: 'About - AI News Intelligence',
  description: 'What AI News Intelligence is, how its AI briefs are made, and their limits.',
};

const linkClass = 'text-accent underline underline-offset-2 hover:no-underline';

export default function AboutPage() {
  return (
    <InfoPage
      title="About"
      intro="AI News Intelligence groups technology news from several publishers into events and writes a short AI brief for each event, with links to the original articles."
    >
      <InfoSection title="How it works">
        <ol className="list-decimal pl-6 space-y-2">
          <li>
            Every hour, the site reads the public RSS feeds of the publishers listed on the{' '}
            <Link href="/sources" className={linkClass}>Sources</Link> page. It stores what each new feed item
            provides (headline, summary or text, link, image link and publication time) and skips items it has
            already stored.
          </li>
          <li>
            Items that are clearly off-topic, such as deals posts, gift guides and trailers, are set aside
            by simple headline rules.
          </li>
          <li>
            A Google Gemini model reads each remaining item, tags its topics and entities, and either adds it
            to an existing event about the same story or starts a new event.
          </li>
          <li>
            For active events, a Gemini model writes a brief from the headlines and feed text of that
            event&apos;s articles: what happened, why it matters, key developments and open questions. When an
            event has articles from more than one publisher, it can also compare their claims.
          </li>
        </ol>
      </InfoSection>

      <InfoSection title="AI summaries can be wrong">
        <ul className={listClass}>
          <li>
            Briefs, topics, entities and event groupings are generated automatically. Nobody reviews them before
            they are shown.
          </li>
          <li>
            Each brief must cite articles from its own event; a brief that cites anything else is rejected. This
            checks the citations, not the facts: a brief can still misread, overstate or leave out what an article
            says.
          </li>
          <li>
            An event covered by a single publisher is shown at most at &quot;medium&quot; severity, because
            nothing corroborates it yet.
          </li>
          <li>
            Two different stories can be merged into one event, and one story can be split into two.
          </li>
        </ul>
        <p>
          Read the original articles before relying on anything here. Every article on this site links to the
          publisher&apos;s page.
        </p>
      </InfoSection>

      <InfoSection title="Who runs it">
        <p>
          This is an independent open-source project. It is not affiliated with the publishers it links to. The
          code is on <ExternalLink href={REPO_URL}>GitHub</ExternalLink>.
        </p>
        <p>
          Questions, corrections and takedown requests: open an issue on{' '}
          <ExternalLink href={ISSUES_URL}>GitHub</ExternalLink>. See also the{' '}
          <Link href="/privacy" className={linkClass}>Privacy</Link> and{' '}
          <Link href="/terms" className={linkClass}>Terms</Link> pages.
        </p>
      </InfoSection>
    </InfoPage>
  );
}
