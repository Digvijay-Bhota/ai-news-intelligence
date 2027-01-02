import React from 'react';
import { InfoPage, InfoSection, ExternalLink, listClass } from '../../components/InfoPage';
import { ISSUES_URL } from '../../lib/site';

export const metadata = {
  title: 'Privacy - AI News Intelligence',
  description: 'What AI News Intelligence stores about visitors: one anonymous cookie, no accounts and no email.',
};

const code = 'font-mono text-sm bg-surface-subtle px-1 rounded';

export default function PrivacyPage() {
  return (
    <InfoPage
      title="Privacy"
      intro="There are no accounts, no sign-in and no email collection, and no advertising scripts. This page lists what is stored and counted."
    >
      <InfoSection title="One anonymous cookie">
        <p>
          When you first use the site it sets one cookie, <code className={code}>ai_news_user_id</code>. It holds a random
          ID that is not derived from anything about you. It lasts one year, is sent only to this site and cannot be
          read by page scripts. It lets the site remember your choices below between visits.
        </p>
      </InfoSection>

      <InfoSection title="What is stored with that ID">
        <ul className={listClass}>
          <li>When the ID was created and when it was last used.</li>
          <li>
            Your settings: preferred topics and sources, and the digest choice. No email address is asked for or stored,
            and no emails are sent.
          </li>
          <li>Articles you save or hide, topics and events you follow, events you have opened, and when you last caught up on your feed.</li>
          <li>
            If you take part in a discussion: your generated display name (you can change it), your posts, votes and
            reports. Posts are public. Posts may be sent to Google&apos;s Gemini API to summarise a discussion.
          </li>
        </ul>
        <p>
          Your browser also keeps your saved, hidden and followed items in its local storage, and briefly caches some
          event data in session storage.
        </p>
      </InfoSection>

      <InfoSection title="Visitor counts">
        <p>
          The site uses Cloudflare Web Analytics to count visits and page views and to measure how quickly pages load.
          Its script sets no cookies, keeps nothing in your browser and is not linked to the cookie ID. It reports
          details such as the page path (without the query string), the referring site, country, browser and device
          type.
        </p>
      </InfoSection>

      <InfoSection title="IP addresses">
        <p>
          To limit how many requests one visitor can make per minute, the server records your IP address with the API
          path, the minute and a request count. These records are not linked to the cookie ID. Older rate-limit records
          are deleted automatically.
        </p>
      </InfoSection>

      <InfoSection title="Suggestions">
        <p>
          If you submit feedback through the suggestion box, only your message and its selected type (idea, bug, or
          other) are stored, and they are not linked to the cookie ID. We do not ask for a name or email, so do not
          include personal details in your message. Rate limiting for suggestions uses your client IP address as already
          described on this page.
        </p>
      </InfoSection>

      <InfoSection title="Other services your visit reaches">
        <ul className={listClass}>
          <li>The site runs on Cloudflare Workers, so Cloudflare processes every request.</li>
          <li>
            Source icons are loaded from Google&apos;s favicon service, and article images directly from the
            publishers&apos; servers. Those services see your IP address and that you are visiting this site.
          </li>
          <li>Links to articles take you to the publishers&apos; own sites, which have their own policies.</li>
          <li>
            Article text from the feeds is sent to Google&apos;s Gemini API to write briefs. Your own data is not, except
            discussion posts as noted above.
          </li>
        </ul>
      </InfoSection>

      <InfoSection title="Your choices">
        <p>
          Clearing this site&apos;s cookies and site data in your browser starts you with a new ID; the old records stay
          on the server but are no longer linked to your browser. There is no self-service deletion yet. For questions
          or a deletion request, open an issue on <ExternalLink href={ISSUES_URL}>GitHub</ExternalLink>. Issues are
          public, so do not post your cookie ID or other personal details there; ask for a private way to share them.
        </p>
      </InfoSection>
    </InfoPage>
  );
}
