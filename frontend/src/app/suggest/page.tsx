import React from 'react';
import { SuggestForm } from '../../components/SuggestForm';

export const metadata = {
  title: 'Suggest an idea - AI News Intelligence',
  description: 'Share an anonymous idea, bug report, or feedback for AI News Intelligence.',
};

export default function SuggestPage() {
  return (
    <article className="max-w-2xl mx-auto py-4">
      <header className="mb-8">
        <h1 className="text-3xl sm:text-4xl font-extrabold text-ink tracking-tight mb-3">
          Suggest an idea
        </h1>
        <p className="text-base text-slate leading-relaxed">
          Have feedback, spotted a bug, or want to suggest a source? Send a short note below — no account or email needed.
        </p>
      </header>

      <SuggestForm />
    </article>
  );
}
