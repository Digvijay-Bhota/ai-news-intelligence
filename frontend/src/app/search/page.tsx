import React from 'react';
import { SearchForm } from '../../components/SearchForm';

export const metadata = {
  title: 'Search - AI News Intelligence',
  description: 'Search technology news events by meaning.',
};

export default function SearchPage() {
  return (
    <article className="max-w-2xl mx-auto py-4">
      <header className="mb-8">
        <h1 className="text-3xl sm:text-4xl font-extrabold text-ink tracking-tight mb-3">Search</h1>
        <p className="text-base text-slate leading-relaxed">
          Describe what you are looking for. Stories are matched by meaning, not only by the exact words.
        </p>
      </header>

      <SearchForm />
    </article>
  );
}
