# Demo guide: a 3-minute tour of the live site

Live site: https://frontend.ai-news-intelligence.workers.dev/

The content changes every hour as new articles arrive, so the stories you see will differ from
any earlier tour. No sign-up is needed: the site gives each browser an anonymous identity, so
follows and saved items stay in that browser.

## 0:00 – Home: the Daily AI Briefing (about 45 seconds)

1. Open the home page (**Intelligence** in the navigation). The **Daily AI Briefing** at the
   top shows the leading stories of the day. Each card has a headline, a short summary, and who
   is involved.
2. Scroll to **More coverage** and the **News Feed**. Use the topic and source filters, or search
   articles, to narrow the feed.

What to point out: every article was fetched by the hourly pipeline, deduplicated and summarized
by Gemini. Titles are shown with their HTML entities decoded, so quotes and ampersands display
correctly.

## 0:45 – Events (about 15 seconds)

3. Open **Events**. **Top Global Events** lists the current events. Each card shows its source
   ("+N more" when there are several) and how many articles cover it.

What to point out: Gemini matches each new article either to an existing event or to a new one.

## 1:00 – One event (about 75 seconds)

4. Open an event. Choose one whose card shows more than one source, if there is one: those show
   the most. Most events currently have a single source (see the README's limitations).
5. **Intelligence Brief**: a summary written only from this event's articles, with key entities
   and the sources it cites. A new brief version is generated only when the set of articles
   changes.
6. **Coverage Intelligence**: the topics and coverage behind the event. On a return visit,
   **Since Last Visit** shows how many articles and sources were added.
7. **Story Evolution**, when shown: claims that changed between brief versions, and newly
   confirmed facts.
8. **Source Perspectives**, when shown: each claim, with what each source says about it.
9. **Source Material**: the original articles, with links to the publishers.
10. **Community Discussion**: readers can post, reply and vote.

What to point out: every article the brief cites is checked to belong to the event, and feed text
is sandboxed before it reaches a prompt.

## 2:15 – Personalization (about 30 seconds)

11. On the event page, use **Follow**. Then open **Topics** (the **Topic Explorer**) and follow
    a topic.
12. Open **For You**: events are ranked by what you follow. Articles saved from the feed appear
    under **Saved**. **Settings** has preferred topics, sources and digest frequency.

What to point out: the browser never calls the backend directly. Each request goes through the
frontend's `/api` routes, which sign it with HMAC and forward it over a Cloudflare service
binding.

## 2:45 – Under the hood (about 15 seconds)

If there is time, mention three engineering choices, all described in
[architecture.md](architecture.md):

- a per-source circuit breaker that backs off a failing feed instead of retrying it every hour;
- batched dedupe lookups, with a count of D1 statements recorded for every pipeline run;
- telemetry for every Gemini request: model, outcome, latency and tokens, with no content stored.
