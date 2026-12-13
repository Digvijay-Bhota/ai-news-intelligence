import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import SuggestPage from '../src/app/suggest/page';

describe('/suggest page', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders kind selector, textarea, and live character count (5-500)', () => {
    render(<SuggestPage />);
    expect(screen.getByRole('heading', { level: 1, name: 'Suggest an idea' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Idea' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Bug' })).not.toBeChecked();
    expect(screen.getByRole('radio', { name: 'Other' })).not.toBeChecked();
    expect(screen.getByText('0 / 500')).toBeInTheDocument();

    const textarea = screen.getByLabelText('Your suggestion');
    expect(textarea.className).toContain('text-base');
    fireEvent.change(textarea, { target: { value: 'Hi' } });
    expect(screen.getByText('2 / 500')).toBeInTheDocument();
    expect(screen.getByText(/At least 5 characters required/)).toBeInTheDocument();

    fireEvent.change(textarea, { target: { value: 'x'.repeat(505) } });
    expect(screen.getByText('505 / 500')).toBeInTheDocument();
    expect(screen.getByText(/Please shorten to 500 characters or fewer/)).toBeInTheDocument();
  });

  it('submits selected kind and message, shows success message, and clears the textarea', async () => {
    const fetchMock = vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, data: { received: true } }), { status: 201 }),
    );

    render(<SuggestPage />);
    fireEvent.click(screen.getByRole('radio', { name: 'Bug' }));
    const textarea = screen.getByLabelText('Your suggestion') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Broken spacing on mobile card' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send suggestion' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Thanks, a person reads these'));
    expect(textarea.value).toBe('');
    expect(fetchMock).toHaveBeenCalledWith('/api/suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Broken spacing on mobile card', kind: 'bug' }),
    });
  });

  it('shows 400 validation error and keeps the typed message', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'message must be 5 to 500 characters' }), { status: 400 }),
    );

    render(<SuggestPage />);
    const textarea = screen.getByLabelText('Your suggestion') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send suggestion' }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('message must be 5 to 500 characters'));
    expect(textarea.value).toBe('abc');
  });

  it('shows 429 rate-limit message ("Please try again later") and keeps the typed message', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Rate limit exceeded' }), { status: 429 }),
    );

    render(<SuggestPage />);
    const textarea = screen.getByLabelText('Your suggestion') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Valid suggestion message' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send suggestion' }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Please try again later'));
    expect(textarea.value).toBe('Valid suggestion message');
  });

  it('shows network error state when fetch rejects and keeps the typed message', async () => {
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));

    render(<SuggestPage />);
    const textarea = screen.getByLabelText('Your suggestion') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'Valid suggestion message' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send suggestion' }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/Network error/i));
    expect(textarea.value).toBe('Valid suggestion message');
  });

  it('validates empty submit locally without calling fetch', () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    render(<SuggestPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Send suggestion' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/5 and 500 characters/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
