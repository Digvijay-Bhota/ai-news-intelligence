'use client';

import React, { useState, useEffect, useMemo } from 'react';
import { Feed } from '../../../components/Feed';
import { fetchTopics } from '../../../lib/api';
import { FollowButton } from '../../../components/FollowButton';
import Link from '../../../components/Link';

export default function TopicPage({ params }: { params: Promise<{ slug: string }> }) {
  const [slug, setSlug] = useState<string | null>(null);
  const [topicName, setTopicName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  // Feed refetches whenever this array's identity changes, so keep one array
  // per slug instead of creating a new one on every render.
  const topicsOverride = useMemo(() => (slug ? [slug] : undefined), [slug]);

  useEffect(() => {
    async function load() {
      try {
        const p = await params;
        setSlug(p.slug);
        const res = await fetchTopics();
        if (res.success && res.data) {
          const found = res.data.find(t => t.slug === p.slug);
          if (found) setTopicName(found.name);
          else setError(true); // Topic not found
        }
      } catch (err) {
        console.error(err);
        setError(true);
      } finally {
        setLoading(false);
      }
    }
    load();
  }, [params]);

  if (loading || !slug) {
    return (
      <div className="space-y-6">
        <div className="h-10 w-48 bg-skeleton rounded animate-pulse mb-8"></div>
        <div className="h-64 bg-skeleton border border-divider rounded-lg animate-pulse"></div>
      </div>
    );
  }

  if (error || !topicName) {
    return (
      <div className="max-w-3xl mx-auto py-12 text-center">
        <h1 className="text-2xl font-bold text-ink">Topic Not Found</h1>
        <p className="mt-2 text-slate">The topic you&apos;re looking for does not exist.</p>
        <Link href="/" className="mt-4 inline-block text-accent hover:underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
          Return to Feed
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="mb-8">
        <Link href="/" className="text-sm font-medium text-accent hover:underline mb-4 inline-block rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
          &larr; Back to Feed
        </Link>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-3xl font-bold text-ink tracking-tight">{topicName}</h2>
            <p className="mt-2 text-lg text-slate">
              Latest intelligence and updates for {topicName}.
            </p>
          </div>
          <FollowButton targetType="topic" targetId={slug} targetName={topicName} label={`Follow ${topicName}`} />
        </div>
      </div>

      <Feed topicsOverride={topicsOverride} />
    </div>
  );
}
