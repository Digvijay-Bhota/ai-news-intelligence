import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { ExplainEvent } from '../src/components/ExplainEvent';

describe('ExplainEvent', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('does nothing until clicked, then shows the explanation and terms', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({ data: { explanation: 'Someone copied AI code.', terms: [{ term: 'credential', meaning: 'A login detail.' }] } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<ExplainEvent eventHash="abc" />);
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Explain this simply' }));

    expect(await screen.findByText('Someone copied AI code.')).toBeInTheDocument();
    expect(screen.getByText('A login detail.')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/events/abc/explain', { method: 'POST' });
  });

  it('shows the error message and lets the reader retry', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'The AI is busy right now.' }, { status: 503 })));
    render(<ExplainEvent eventHash="abc" />);

    fireEvent.click(screen.getByRole('button'));

    expect(await screen.findByText('The AI is busy right now.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
  });
});
