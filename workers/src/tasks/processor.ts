/**
 * AI Article Processor
 */

import type { Env, ArticleRaw } from '../types';
import { createDbClient } from '../db/client';
import { generateEnrichment, matchEventToCluster, type GeminiResponse } from './gemini';
import { attemptsMetadata, GeminiDeferredError, getModelRoute, runGeminiTask } from './model-router';
import { formatSandboxedArticleForEnrichment, PROMPT_SANDBOX_SECURITY_RULES } from './prompt-sandbox';
import { MATCH_WINDOW_EVENT_LIMIT, MATCH_WINDOW_SECONDS, selectMatchCandidates, type MatchCandidateEvent } from './event-candidates';

export async function processArticle(env: Env, article: ArticleRaw): Promise<void> {
  const db = createDbClient(env);
  const plannedModel = getModelRoute(env, 'enrichment')[0];
  const aiJob = await db.createAiJob({
    article_raw_id: article.id,
    job_type: 'enrichment',
    model: plannedModel,
    status: 'running',
  });

  try {
    const sandboxedArticle = formatSandboxedArticleForEnrichment({
      id: article.id,
      source: `Source #${article.source_id}`,
      published_at: article.published_at,
      title: article.title,
      summary: article.summary,
      raw_content: article.raw_content,
    });

    const prompt = `Analyze this article and return ONLY a JSON object with exactly the following structure:
{
  "summary": "string",
  "topics": ["string"],
  "events": [
    {
      "title": "string",
      "description": "string",
      "severity": "low|medium|high|critical"
    }
  ]
}

${PROMPT_SANDBOX_SECURITY_RULES}

CRITICAL INSTRUCTIONS:
- Output JSON ONLY. No markdown formatting, no code fences (\`\`\`json).
- If there are no meaningful events, return an empty array for events: []
- title must be a non-empty string.
- description must be a non-empty string.
- severity must be exactly one of: low, medium, high, critical.
- Do NOT use null for any event fields.

UNTRUSTED ARTICLE EVIDENCE:
<grounded_evidence>
${sandboxedArticle}
</grounded_evidence>`;

    // Output is validated per model attempt, so an invalid response can fall back.
    const { value: enrichment, model: servedModel } = await runGeminiTask(env, 'enrichment', async (model) => {
      const result = await generateEnrichment(env, prompt, model);
      validateEnrichment(result);
      return result;
    });

    // Save content
    await db.createArticleContent({
      article_raw_id: article.id,
      cleaned_text: enrichment.summary,
      extracted_entities: JSON.stringify({ topics: enrichment.topics, events: enrichment.events }),
    });

    // Save topics
    for (const topicName of enrichment.topics) {
      const slug = topicName.toLowerCase().replace(/[^a-z0-9]/g, '-');
      let topic = await db.getTopicBySlug(slug);
      if (!topic) {
        const id = await db.createTopic(topicName, slug);
        topic = { id, name: topicName, slug, description: null, parent_id: null, active: 1, created_at: 0 };
      }
      await db.linkArticleTopic(article.id, topic.id, 1.0);
    }

    // Candidate events for matching: active events with an article published
    // in the window before this article (see event-candidates.ts).
    let windowEvents: MatchCandidateEvent[] = [];
    if (enrichment.events.length > 0) {
      const anchor = article.published_at ?? Math.floor(Date.now() / 1000);
      windowEvents = await db.getEventMatchCandidates(anchor - MATCH_WINDOW_SECONDS, MATCH_WINDOW_EVENT_LIMIT);
    }

    // Save events
    for (const eventData of enrichment.events) {
      let matchedEventId: number | null = null;
      let eventHash = '';

      // Only events that share enough words with this one are offered to
      // Gemini; with none, no match call is made and a new event is created.
      const candidateEvents = selectMatchCandidates(
        { title: eventData.title, description: eventData.description ?? null, articleTitle: article.title },
        windowEvents
      ).map(({ event }) => ({ id: event.id, event_hash: event.event_hash, title: event.title, description: event.description, severity: event.severity }));

      if (candidateEvents.length > 0) {
        try {
          const { value: matchResult } = await runGeminiTask(env, 'event_match', (model) =>
            matchEventToCluster(env, { title: eventData.title, description: eventData.description }, candidateEvents, model)
          );

          if (matchResult.match && matchResult.event_id) {
            // Verify event_id is actually in candidates
            if (candidateEvents.some(c => c.id === matchResult.event_id)) {
              matchedEventId = matchResult.event_id;
            }
          }
        } catch (error) {
          // Failure in matching should gracefully fallback to new event creation
          console.warn('Semantic matching failed, falling back to new event creation', error);
        }
      }

      if (matchedEventId !== null) {
        await db.linkArticleEvent(article.id, matchedEventId, 1.0);
      } else {
        eventHash = await generateEventHash(eventData.title, eventData.description ?? '');
        let event = await db.getEventByHash(eventHash);
        if (!event) {
          const id = await db.createEvent({
            event_hash: eventHash,
            title: eventData.title,
            description: eventData.description,
            severity: eventData.severity,
            started_at: null,
            ended_at: null,
            status: 'active',
          });
          event = { id, event_hash: eventHash, ...eventData, started_at: null, ended_at: null, status: 'active', created_at: 0 };
        }
        await db.linkArticleEvent(article.id, event.id, 1.0);
      }
    }

    await db.updateArticleStatus(article.id, 'processed');
    if (servedModel === plannedModel) {
      await db.updateAiJobStatus(aiJob.id, 'completed', JSON.stringify(enrichment));
    } else {
      await db.updateAiJobStatus(aiJob.id, 'completed', JSON.stringify(enrichment), undefined, servedModel);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    // A deferred job made no judgement about the article: it does not count
    // against the article's retry budget (see listRetryableFailedArticles).
    const deferred = error instanceof GeminiDeferredError;
    const metadata = attemptsMetadata('enrichment', error);
    if (metadata) {
      await db.createAiLog(aiJob.id, message, deferred ? 'warning' : 'error', metadata);
    } else {
      await db.createAiLog(aiJob.id, message, 'error');
    }
    await db.updateAiJobStatus(aiJob.id, deferred ? 'deferred' : 'failed', undefined, message);
    throw error;
  }
}

export function validateEnrichment(data: any): asserts data is GeminiResponse {
  if (!data || typeof data !== 'object') {
    throw new Error('Invalid structure: expected a JSON object');
  }
  if (typeof data.summary !== 'string') {
    throw new Error('Invalid structure: summary must be a string');
  }
  if (!Array.isArray(data.topics) || !data.topics.every((t: any) => typeof t === 'string')) {
    throw new Error('Invalid structure: topics must be an array of strings');
  }
  if (!Array.isArray(data.events)) {
    throw new Error('Invalid structure: events must be an array');
  }

  const severities = ['low', 'medium', 'high', 'critical'];
  for (const e of data.events) {
    if (!e || typeof e !== 'object') {
      throw new Error('Invalid event structure: event must be an object');
    }
    if (typeof e.title !== 'string' || e.title.trim() === '') {
      throw new Error('Invalid event structure: title must be a non-empty string');
    }
    if (typeof e.description !== 'string' || e.description.trim() === '') {
      throw new Error('Invalid event structure: description must be a non-empty string');
    }
    if (!severities.includes(e.severity)) {
      throw new Error('Invalid event structure: severity must be one of low, medium, high, critical');
    }
  }
}

async function generateEventHash(title: string, description: string): Promise<string> {
  const input = `${title.toLowerCase().trim()}|${description.toLowerCase().trim()}`;
  const encoder = new TextEncoder();
  const data = encoder.encode(input);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
