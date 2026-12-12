/**
 * Theme toggle: Auto / Light / Dark, remembered in localStorage, with safe
 * fallbacks when storage is unavailable, and the pre-paint script.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ThemeToggle } from '../src/components/ThemeToggle';
import { THEME_INIT_SCRIPT, THEME_STORAGE_KEY, parseThemePreference } from '../src/lib/theme';

const root = document.documentElement;

beforeEach(() => {
  localStorage.clear();
  root.removeAttribute('data-theme');
});

afterEach(() => {
  vi.restoreAllMocks();
});

const pressed = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed');

describe('ThemeToggle', () => {
  it('offers Auto, Light and Dark, with Auto selected by default', () => {
    render(<ThemeToggle />);
    expect(screen.getByRole('group', { name: 'Colour theme' })).toBeInTheDocument();
    expect(pressed('Auto')).toBe('true');
    expect(pressed('Light')).toBe('false');
    expect(pressed('Dark')).toBe('false');
    expect(root).not.toHaveAttribute('data-theme');
  });

  it('applies and remembers Dark, then Light', () => {
    render(<ThemeToggle />);
    fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
    expect(root).toHaveAttribute('data-theme', 'dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(pressed('Dark')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Light' }));
    expect(root).toHaveAttribute('data-theme', 'light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
  });

  it('Auto clears the attribute and the stored choice, so the device setting applies', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    new Function(THEME_INIT_SCRIPT)();
    render(<ThemeToggle />);
    expect(pressed('Dark')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
    expect(root).not.toHaveAttribute('data-theme');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
    expect(pressed('Auto')).toBe('true');
  });

  it('shows the remembered choice on load (the head script has set it on <html>)', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    new Function(THEME_INIT_SCRIPT)();
    render(<ThemeToggle />);
    expect(pressed('Light')).toBe('true');
  });

  it('still switches the theme when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    render(<ThemeToggle />);
    expect(pressed('Auto')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
    expect(root).toHaveAttribute('data-theme', 'dark');
    expect(pressed('Dark')).toBe('true');
  });

  it('ignores an unrecognised stored value', () => {
    expect(parseThemePreference('sepia')).toBe('auto');
    expect(parseThemePreference(null)).toBe('auto');
    localStorage.setItem(THEME_STORAGE_KEY, 'sepia');
    new Function(THEME_INIT_SCRIPT)();
    render(<ThemeToggle />);
    expect(pressed('Auto')).toBe('true');
  });
});

describe('theme pre-paint script', () => {
  const run = () => new Function(THEME_INIT_SCRIPT)();

  it('applies a stored Light or Dark choice before React hydrates', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    run();
    expect(root).toHaveAttribute('data-theme', 'dark');
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    run();
    expect(root).toHaveAttribute('data-theme', 'light');
  });

  it('leaves the device setting alone for Auto, junk values and blocked storage', () => {
    run();
    expect(root).not.toHaveAttribute('data-theme');
    localStorage.setItem(THEME_STORAGE_KEY, 'sepia');
    run();
    expect(root).not.toHaveAttribute('data-theme');
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(run).not.toThrow();
    expect(root).not.toHaveAttribute('data-theme');
  });
});
