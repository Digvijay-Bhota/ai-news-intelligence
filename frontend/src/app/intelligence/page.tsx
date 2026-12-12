import type { Metadata } from 'next';
import { EventIntelligenceView } from '../../components/EventIntelligenceView';

export const metadata: Metadata = {
  title: 'Event Intelligence — AI News Intelligence',
  description:
    'Ranked active events showing source corroboration, intelligence brief snippets, and where newsroom reporting agrees or differs.',
};

export default function EventIntelligencePage() {
  return <EventIntelligenceView />;
}
