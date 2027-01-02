'use client';

import React, { useState } from 'react';
import Link from '../Link';
import type { BriefingStory } from '../../lib/dailyBriefing';
import { formatBriefTimestampUtc, getBriefUpdateNotice } from '../../lib/briefStatus';
import { formatRelativeTime, plural } from '../../lib/utils';
import { ShareButton } from '../ShareButton';
import { StoryCard } from '../StoryCard';

type FieldVariant = 'accent' | 'default' | 'muted';

function StoryField({
  label,
  children,
  lead,
  variant = 'default',
}: {
  label: string;
  children: React.ReactNode;
  lead: boolean;
  variant?: FieldVariant;
}) {
  const wrapperClass =
    variant === 'accent'
      ? 'border-l-2 border-accent pl-3.5'
      : variant === 'muted'
        ? 'rounded-md border border-border bg-surface-subtle px-3 py-2.5'
        : '';

  const labelClass =
    variant === 'accent'
      ? 'text-accent'
      : 'text-slate';

  const bodyClass =
    variant === 'muted'
      ? 'font-sans text-xs leading-relaxed text-slate'
      : lead && variant === 'accent'
        ? 'font-serif text-[15px] leading-relaxed text-charcoal'
        : 'font-sans text-sm leading-relaxed text-charcoal';

  return (
    <div className={wrapperClass}>
      <dt className={`font-sans text-[11px] font-bold uppercase tracking-widest mb-1 ${labelClass}`}>
        {label}
      </dt>
      <dd className={bodyClass}>{children}</dd>
    </div>
  );
}

function EntitiesList({ entities }: { entities: BriefingStory['entities'] }) {
  if (entities.length === 0) return null;
  return (
    <div>
      <dt className="font-sans text-[11px] font-bold uppercase tracking-widest text-slate mb-1.5">
        Who&apos;s involved
      </dt>
      <dd>
        <ul className="flex flex-wrap gap-1.5" aria-label="Who's involved">
          {entities.map(e => (
            <li
              key={e.name}
              className="inline-flex max-w-full items-center gap-1 rounded border border-divider bg-paper px-2 py-0.5 font-sans text-xs text-charcoal"
            >
              <span className="truncate font-semibold">{e.name}</span>
              {e.type && <span className="shrink-0 text-slate">· {e.type}</span>}
            </li>
          ))}
        </ul>
      </dd>
    </div>
  );
}

function BriefNotice({ story }: { story: BriefingStory }) {
  const notice = getBriefUpdateNotice(
    story.latestAttempt,
    story.briefOutdated,
    story.unincorporatedArticleCount
  );
  if (!notice) return null;

  const toneClasses =
    notice.tone === 'failed'
      ? 'border-developing-border bg-developing-soft text-ink'
      : notice.tone === 'deferred'
        ? 'border-developing-border bg-surface-subtle text-charcoal'
        : notice.tone === 'generating'
          ? 'border-accent-border bg-accent-soft text-ink'
          : 'border-border bg-surface-subtle text-slate';

  const details: string[] = [];
  if (story.briefGeneratedAt) {
    details.push(`Last summary ${formatBriefTimestampUtc(story.briefGeneratedAt)}`);
  }
  if (notice.unincorporatedArticleCount > 0) {
    details.push(`${plural(notice.unincorporatedArticleCount, 'newer article')} not yet included`);
  }

  const showDetails = (notice.tone !== 'stale' || notice.unincorporatedArticleCount > 0) && details.length > 0;

  return (
    <div role="status" className={`rounded border px-3 py-2 font-sans text-xs leading-relaxed ${toneClasses}`}>
      <p className={notice.tone === 'stale' ? '' : 'font-medium'}>{notice.message}</p>
      {showDetails && <p className="mt-1 text-[11px] text-slate">{details.join(' · ')}</p>}
    </div>
  );
}

function StoryMetaRow({ story, lead, position }: { story: BriefingStory; lead: boolean; position: number }) {
  return (
    <div className="flex flex-col gap-2 font-sans text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span
            className="font-mono font-semibold tabular-nums tracking-wider text-slate"
            aria-hidden="true"
          >
            {String(position).padStart(2, '0')}
          </span>

          {lead && (
            <span className="rounded-full bg-ink px-2 py-0.5 text-[10px] font-bold uppercase tracking-widest text-paper">
              Lead story
            </span>
          )}

          {story.isCritical && (
            <span className="inline-flex items-center gap-1 rounded-full border border-developing-border bg-developing-soft px-2 py-0.5 font-bold uppercase tracking-wider text-developing">
              <span className="h-1.5 w-1.5 rounded-full bg-developing" aria-hidden="true" />
              Critical
            </span>
          )}

          {story.isDeveloping && (
            <span className="inline-flex items-center gap-1 rounded-full border border-developing-border bg-developing-soft px-2 py-0.5 font-bold uppercase tracking-wider text-developing">
              <span className="h-1.5 w-1.5 rounded-full bg-developing" aria-hidden="true" />
              Developing
            </span>
          )}
        </div>

        {story.lastActivityAt !== null && (
          <time
            dateTime={new Date(story.lastActivityAt * 1000).toISOString()}
            className="font-medium text-slate whitespace-nowrap"
          >
            Updated {formatRelativeTime(story.lastActivityAt)}
          </time>
        )}
      </div>

      {story.topics.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {story.topics.map(t => (
            <span
              key={t}
              className="rounded border border-border bg-surface-subtle px-2 py-0.5 font-medium text-charcoal"
            >
              {t}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function BriefingStoryCard({ story, lead = false, position }: { story: BriefingStory; lead?: boolean; position: number }) {
  const href = `/events/${story.hash}`;
  // On phones the shorter cards keep "Why it matters" and hold the rest until asked.
  const [expanded, setExpanded] = useState(false);
  const extraClass = lead || expanded ? undefined : 'hidden sm:block';
  const hasExtra = Boolean(story.change || story.uncertainty || story.entities.length > 0);
  const notice = getBriefUpdateNotice(
    story.latestAttempt,
    story.briefOutdated,
    story.unincorporatedArticleCount,
  );
  const hasSupportingBrief = Boolean(
    story.whyItMatters || story.change || story.uncertainty || story.entities.length > 0,
  );

  return (
    <StoryCard
      href={href}
      title={story.title}
      summary={story.summary}
      image={story.image}
      category={story.category}
      headingLevel={lead ? 'h2' : 'h3'}
      lead={lead}
      highFetchPriority={lead}
      showMediaCaption={lead}
      eyebrow={<StoryMetaRow story={story} lead={lead} position={position} />}
      original={
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-sans text-xs text-slate">
          <Link
            href={`${href}#source-material`}
            aria-label={`${plural(story.sourceCount, 'source')} and ${plural(story.articleCount, 'article')} for: ${story.title}`}
            className="inline-flex min-h-[44px] items-center py-2 rounded font-semibold hover:text-ink hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {plural(story.sourceCount, 'source')} · {plural(story.articleCount, 'article')}
          </Link>
          {story.citationCount > 0 && (
            <>
              <span className="text-muted" aria-hidden="true">·</span>
              <Link
                href={`${href}#evidence-sources`}
                aria-label={`${plural(story.citationCount, 'citation')} for: ${story.title}`}
                className="inline-flex min-h-[44px] items-center py-2 rounded font-semibold hover:text-ink hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {plural(story.citationCount, 'citation')}
              </Link>
            </>
          )}
        </div>
      }
      actions={
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <ShareButton path={href} title={story.title} />
          <Link
            href={href}
            aria-label={`Read the full story: ${story.title}`}
            className="inline-flex min-h-[44px] shrink-0 items-center gap-1 py-2 rounded font-bold uppercase tracking-widest text-accent hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Full story <span aria-hidden="true">→</span>
          </Link>
        </div>
      }
    >
      {hasSupportingBrief && (
        <dl className="space-y-3.5 border-t border-divider/80 pt-3.5">
          {story.whyItMatters && (
            <StoryField label="Why it matters" lead={lead} variant="accent">
              {story.whyItMatters}
            </StoryField>
          )}
          <div className={extraClass}>
            <div className="space-y-3.5">
              {story.change && (
                <StoryField label={story.change.label} lead={lead}>
                  {story.change.text}
                </StoryField>
              )}
              {story.uncertainty && (
                <StoryField label="What's uncertain" lead={lead} variant="muted">
                  {story.uncertainty}
                </StoryField>
              )}
              <EntitiesList entities={story.entities} />
            </div>
          </div>
        </dl>
      )}

      {!lead && !expanded && hasExtra && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          aria-label={`More context for: ${story.title}`}
          className="inline-flex min-h-[44px] items-center self-start rounded font-sans text-xs font-bold uppercase tracking-widest text-slate hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent sm:hidden"
        >
          More context
        </button>
      )}

      {notice && <BriefNotice story={story} />}
    </StoryCard>
  );
}
