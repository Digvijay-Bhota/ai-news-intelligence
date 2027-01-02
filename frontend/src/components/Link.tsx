import NextLink from 'next/link';
import type { ComponentProps } from 'react';

/**
 * next/link without prefetching. vinext fetches every link that scrolls into view, and each
 * fetch is a Worker request, so one visit to a list page spent dozens of the free plan's
 * 100,000 a day.
 */
export default function Link(props: ComponentProps<typeof NextLink>) {
  return <NextLink prefetch={false} {...props} />;
}
