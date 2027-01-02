'use client';

import React, { useState } from 'react';
import Link from './Link';
import type { Article } from '../types';
import { ExternalLinkIcon, BookmarkIcon, EyeOffIcon } from './icons';
import { useUserArticles } from '../lib/userArticlesContext';
import { StoryCard, storyOriginalLinkClass } from './StoryCard';

export function ArticleCard({ article }: { article: Article }) {
  const { savedArticles, saveArticle, unsaveArticle, hideArticle } = useUserArticles();
  const [isSaving, setIsSaving] = useState(false);
  const [isHiding, setIsHiding] = useState(false);

  const isSaved = savedArticles.some(s => s.article.id === article.id);

  const handleSaveToggle = async (e: React.MouseEvent) => {
    e.preventDefault();
    if (isSaving) return;
    setIsSaving(true);
    try {
      if (isSaved) { await unsaveArticle(article.id); }
      else { await saveArticle(article); }
    } finally { setIsSaving(false); }
  };

  const handleHide = async (e: React.MouseEvent) => {
    e.preventDefault();
    if (isHiding) return;
    setIsHiding(true);
    try { await hideArticle(article.id); }
    finally { setIsHiding(false); }
  };

  return (
    <StoryCard
      href={`/article/${article.id}`}
      title={article.title}
      summary={article.summary}
      image={article.image_url ? { url: article.image_url, credit: article.image_credit } : null}
      category={article.category}
      source={article.source}
      publishedAt={article.published_at}
      original={
        <a
          href={article.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Read full article at source: ${article.title}`}
          className={storyOriginalLinkClass}
        >
          Read at source <ExternalLinkIcon className="w-3.5 h-3.5" />
        </a>
      }
      actions={
        <>
          <button
            onClick={handleSaveToggle}
            disabled={isSaving}
            aria-label={isSaved ? 'Unsave article' : 'Save article'}
            className={`inline-flex min-h-[44px] min-w-[44px] items-center justify-center p-1.5 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent transition-colors ${isSaved ? 'text-accent' : 'text-slate hover:text-charcoal'}`}
          >
            <BookmarkIcon className="w-4 h-4" solid={isSaved} />
          </button>
          <button
            onClick={handleHide}
            disabled={isHiding}
            aria-label="Hide article"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center p-1.5 rounded text-slate hover:text-charcoal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent transition-colors"
          >
            <EyeOffIcon className="w-4 h-4" />
          </button>
        </>
      }
    >
      {article.events.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {article.events.slice(0, 2).map((ev, idx) => (
            <Link
              key={idx}
              href={`/events/${ev.hash}`}
              className="rounded-full bg-accent-soft px-2.5 py-1 font-sans text-xs font-medium text-accent hover:underline underline-offset-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              {ev.title.length > 28 ? ev.title.slice(0, 28) + '…' : ev.title}
            </Link>
          ))}
        </div>
      )}
    </StoryCard>
  );
}
