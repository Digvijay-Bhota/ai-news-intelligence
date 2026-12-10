'use client';

import React from 'react';
import Link from 'next/link';
import type { BriefingStory } from '../../lib/dailyBriefing';
import { formatBriefTimestampUtc, getBriefUpdateNotice } from '../../lib/briefStatus';
import { formatRelativeTime } from '../../lib/utils';
import { ShareButton } from '../ShareButton';
import { StoryVisual } from './StoryVisual';

function plural(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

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
        ? 'rounded-md border border-divider/80 bg-paper/75 px-3 py-2.5'
        : '';

  const labelClass =
    variant === 'accent'
      ? 'text-accent'
      : 'text-slate';

  const bodyClass =
    variant === 'muted'
      ? 'font-sans text-xs sm:text-sm leading-relaxed text-slate'
      : lead && variant === 'accent'
        ? 'font-serif text-[15px] sm:text-base leading-relaxed text-charcoal'
        : 'font-sans text-sm leading-relaxed text-charcoal/90';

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
      ? 'border-amber-300/80 bg-amber-50/75 text-amber-950'
      : notice.tone === 'deferred'
        ? 'border-amber-200/80 bg-paper/90 text-charcoal'
        : notice.tone === 'generating'
          ? 'border-accent/35 bg-accent/5 text-charcoal'
          : 'border-divider bg-paper/75 text-slate';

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
    <div className="mb-3 flex flex-col gap-2 font-sans text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span
            className="font-mono font-semibold tabular-nums tracking-wider text-slate"
            aria-hidden="true"
          >
            {String(position).padStart(2, '0')}
          </span>

          {lead && (
            <span className="rounded bg-ink px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-widest text-paper">
              Lead story
            </span>
          )}

          {story.isCritical && (
            <span className="inline-flex items-center gap-1 rounded border border-breaking/30 bg-breaking/10 px-1.5 py-0.5 font-bold uppercase tracking-wider text-red-700 dark:text-breaking">
              <span className="h-1.5 w-1.5 rounded-full bg-breaking" aria-hidden="true" />
              Critical
            </span>
          )}

          {story.isDeveloping && (
            <span className="inline-flex items-center gap-1 rounded border border-developing/30 bg-developing/10 px-1.5 py-0.5 font-bold uppercase tracking-wider text-amber-800 dark:text-developing">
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
              className="rounded border border-divider bg-paper px-2 py-0.5 font-medium text-charcoal"
            >
              {t}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function StoryCardFooter({
  href,
  story,
  lead,
}: {
  href: string;
  story: BriefingStory;
  lead: boolean;
}) {
  return (
    <div
      className={`mt-auto flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-divider font-sans text-xs text-slate ${
        lead ? 'px-5 py-3.5 sm:px-8 sm:py-4 lg:col-span-12' : 'pt-3.5'
      }`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <Link
          href={`${href}#source-material`}
          aria-label={`${plural(story.sourceCount, 'source')} and ${plural(story.articleCount, 'article')} for: ${story.title}`}
          className="rounded font-semibold hover:text-ink hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {plural(story.sourceCount, 'source')} · {plural(story.articleCount, 'article')}
        </Link>
        {story.citationCount > 0 && (
          <>
            <span className="text-divider" aria-hidden="true">·</span>
            <Link
              href={`${href}#evidence-sources`}
              aria-label={`${plural(story.citationCount, 'citation')} for: ${story.title}`}
              className="rounded font-semibold hover:text-ink hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {plural(story.citationCount, 'citation')}
            </Link>
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <ShareButton path={href} title={story.title} className="-ml-2 sm:ml-0" />
        <Link
          href={href}
          aria-label={`Read the full story: ${story.title}`}
          className="inline-flex shrink-0 items-center gap-1 rounded font-bold uppercase tracking-widest text-accent hover:underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          Full story <span aria-hidden="true">→</span>
        </Link>
      </div>
    </div>
  );
}

export function BriefingStoryCard({ story, lead = false, position }: { story: BriefingStory; lead?: boolean; position: number }) {
  const href = `/events/${story.hash}`;
  const titleId = `briefing-story-${story.hash}`;
  const HeadingTag = lead ? 'h2' : 'h3';

  const cardAccentBorder = story.isCritical
    ? 'border-t-2 border-t-breaking'
    : story.isDeveloping
      ? 'border-t-2 border-t-developing'
      : lead
        ? 'border-t-2 border-t-ink'
        : '';

  if (lead) {
    const notice = getBriefUpdateNotice(
      story.latestAttempt,
      story.briefOutdated,
      story.unincorporatedArticleCount
    );
    const hasSidebarContent = Boolean(
      story.change || story.uncertainty || story.entities.length > 0 || notice,
    );

    return (
      <article
        aria-labelledby={titleId}
        className={`group flex flex-col overflow-hidden rounded-lg border border-divider ${cardAccentBorder} bg-surface transition-colors motion-reduce:transition-none hover:border-slate/75 focus-within:border-slate lg:grid lg:grid-cols-12 ${
          hasSidebarContent ? 'lg:grid-rows-[auto_1fr]' : ''
        }`}
      >
        <StoryVisual
          seed={story.topics[0] ?? story.hash}
          label={hasSidebarContent ? (story.topics[0] ?? null) : null}
          priority
          className={
            hasSidebarContent
              ? 'min-h-[4.5rem] border-b border-divider sm:min-h-[5rem] lg:col-span-5 lg:col-start-8 lg:row-start-1 lg:min-h-[8.5rem] lg:border-l'
              : 'min-h-[2.25rem] border-b border-divider sm:px-8 lg:col-span-12'
          }
        />

        <div
          className={`flex min-w-0 flex-col p-5 sm:p-8 ${
            hasSidebarContent
              ? 'lg:col-span-7 lg:col-start-1 lg:row-start-1 lg:row-span-2'
              : 'lg:col-span-12'
          }`}
        >
          <StoryMetaRow story={story} lead position={position} />

          <HeadingTag
            id={titleId}
            className="mb-3.5 max-w-[38ch] font-serif text-2xl font-bold leading-[1.15] tracking-[-0.015em] text-ink sm:text-3xl lg:text-[2.125rem]"
          >
            <Link
              href={href}
              className="rounded decoration-accent/55 underline-offset-4 group-hover:underline hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {story.title}
            </Link>
          </HeadingTag>

          <p className="max-w-[62ch] font-serif text-base leading-[1.65] text-charcoal/90 sm:text-lg">
            {story.summary}
          </p>

          {story.whyItMatters && (
            <dl className="mt-6 max-w-[62ch] border-t border-divider/80 pt-5">
              <StoryField label="Why it matters" lead variant="accent">
                {story.whyItMatters}
              </StoryField>
            </dl>
          )}
        </div>

        {hasSidebarContent && (
          <div className="flex min-w-0 flex-col justify-between gap-4 border-t border-divider bg-paper/45 p-5 sm:p-6 lg:col-span-5 lg:col-start-8 lg:row-start-2 lg:border-t-0 lg:border-l lg:px-7 lg:py-6">
            {(story.change || story.uncertainty || story.entities.length > 0) && (
              <dl className="space-y-4">
                {story.change && (
                  <StoryField label={story.change.label} lead>
                    {story.change.text}
                  </StoryField>
                )}
                {story.uncertainty && (
                  <StoryField label="What's uncertain" lead variant="muted">
                    {story.uncertainty}
                  </StoryField>
                )}
                <EntitiesList entities={story.entities} />
              </dl>
            )}
            {notice && <BriefNotice story={story} />}
          </div>
        )}

        <StoryCardFooter href={href} story={story} lead />
      </article>
    );
  }

  const secondaryNotice = getBriefUpdateNotice(
    story.latestAttempt,
    story.briefOutdated,
    story.unincorporatedArticleCount
  );
  const hasSupportingBrief = Boolean(
    story.whyItMatters || story.change || story.uncertainty || story.entities.length > 0,
  );

  return (
    <article
      aria-labelledby={titleId}
      className={`group flex min-w-0 flex-col overflow-hidden rounded-lg border border-divider ${cardAccentBorder} bg-surface transition-colors motion-reduce:transition-none hover:border-slate/75 focus-within:border-slate`}
    >
      <StoryVisual
        seed={story.topics[0] ?? story.hash}
        className="min-h-[2.25rem] border-b border-divider"
      />

      <div className="flex min-w-0 flex-1 flex-col p-5 sm:p-6">
        <StoryMetaRow story={story} lead={false} position={position} />

        <HeadingTag
          id={titleId}
          className="mb-2.5 font-serif text-lg font-bold leading-snug tracking-[-0.01em] text-ink sm:text-xl"
        >
          <Link
            href={href}
            className="rounded decoration-accent/55 underline-offset-4 group-hover:underline hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {story.title}
          </Link>
        </HeadingTag>

        <p className="mb-5 max-w-[60ch] font-sans text-sm leading-relaxed text-charcoal/85 line-clamp-3">
          {story.summary}
        </p>

        {hasSupportingBrief && (
          <dl className="mb-5 flex-1 space-y-3.5 border-t border-divider/80 pt-4">
            {story.whyItMatters && (
              <StoryField label="Why it matters" lead={false} variant="accent">
                {story.whyItMatters}
              </StoryField>
            )}
            {story.change && (
              <StoryField label={story.change.label} lead={false}>
                {story.change.text}
              </StoryField>
            )}
            {story.uncertainty && (
              <StoryField label="What's uncertain" lead={false} variant="muted">
                {story.uncertainty}
              </StoryField>
            )}
            <EntitiesList entities={story.entities} />
          </dl>
        )}

        {secondaryNotice && (
          <div className="mb-4">
            <BriefNotice story={story} />
          </div>
        )}

        <StoryCardFooter href={href} story={story} lead={false} />
      </div>
    </article>
  );
}
