import { headers } from 'next/headers';
import { getClientIpHeaders } from './bff';

/**
 * The visitor's address for a backend call made while a page renders. Without it the backend
 * counts every visitor's page views against one rate limit.
 */
export async function getVisitorIpHeaders(): Promise<Record<string, string>> {
  try {
    return getClientIpHeaders({ headers: await headers() });
  } catch {
    return {};
  }
}
