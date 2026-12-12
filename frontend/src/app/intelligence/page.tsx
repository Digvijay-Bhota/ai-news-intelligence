import type { Metadata } from 'next';
import { EventIntelligenceView } from '../../components/EventIntelligenceView';
import { socialMetadata } from '../../lib/social-metadata';

export const metadata: Metadata = socialMetadata({
  title: 'Event Intelligence',
  description:
    'Ranked active events showing source corroboration, intelligence brief snippets, and where newsroom reporting agrees or differs.',
  path: '/intelligence',
});

export default function EventIntelligencePage() {
  return <EventIntelligenceView />;
}
