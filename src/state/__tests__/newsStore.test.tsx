import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import type { ReactElement } from 'react';
import type { NewsStore } from '../newsStore';

function rss(items: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>T</title>${items}</channel></rss>`;
}

function item(title: string, link: string, pubDate: string): string {
    return `<item><title>${title}</title><link>${link}</link><pubDate>${pubDate}</pubDate></item>`;
}

function xmlResponse(body: string): Response {
    return new Response(body, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
}

/**
 * Fake fetch for the same-origin /feeds/<id> transport. Feeds in `ready` answer at once; every
 * other feed waits for releaseAll() and then answers with its `held` body or an empty channel.
 */
function stubFeeds(ready: Record<string, string>, held: Record<string, string> = {}): { releaseAll: () => void } {
    const waiting: Array<() => void> = [];
    let released = false;
    vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL) => {
            const id = String(input).replace('/feeds/', '');
            if (id in ready) return Promise.resolve(xmlResponse(ready[id]));
            const answer = (): Response => xmlResponse(held[id] ?? rss(''));
            if (released) return Promise.resolve(answer());
            return new Promise<Response>((resolve) => {
                waiting.push(() => resolve(answer()));
            });
        }),
    );
    return {
        releaseAll: () => {
            released = true;
            waiting.splice(0).forEach((release) => release());
        },
    };
}

async function mountStore(): Promise<() => NewsStore> {
    // NewsProvider fetches once per module load, so every test imports a fresh copy.
    const { NewsProvider, useNews } = await import('../newsStore');
    let latest: NewsStore | null = null;
    function Probe(): ReactElement | null {
        const store = useNews();
        useEffect(() => {
            latest = store;
        });
        return null;
    }
    render(
        <NewsProvider>
            <Probe />
        </NewsProvider>,
    );
    return () => {
        if (latest === null) throw new Error('store was never rendered');
        return latest;
    };
}

// Each test imports a fresh store module graph, which is slow on a cold or busy runner, so the
// waits and the tests get more room than the 1 s and 5 s defaults.
const WAIT = { timeout: 5_000 };
const TEST_TIMEOUT_MS = 15_000;

describe('NewsProvider refresh', () => {
    beforeEach(() => {
        localStorage.clear();
        vi.resetModules();
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        localStorage.clear();
    });

    it('shows a feed as soon as it loads instead of waiting for the slowest one', async () => {
        const feeds = stubFeeds({
            'bbc-world': rss(item('Fast feed story', 'https://example.com/fast', 'Thu, 15 Oct 2026 10:00:00 GMT')),
        });
        const store = await mountStore();

        await waitFor(() => {
            expect(store().articles.map((a) => a.headline)).toEqual(['Fast feed story']);
        }, WAIT);
        expect(store().isRefreshing).toBe(true);
        expect(store().isLoading).toBe(false);

        feeds.releaseAll();
        await waitFor(() => {
            expect(store().isRefreshing).toBe(false);
        }, WAIT);
        expect(store().feedHealth.filter((health) => health.status === 'loading')).toEqual([]);
    }, TEST_TIMEOUT_MS);

    it('waits for every feed before notifying about trending stories', async () => {
        localStorage.setItem(
            'newsfeed_state_v2',
            JSON.stringify({
                version: 2,
                saved: [],
                readIds: [],
                seenIds: [],
                filters: { topics: [], sources: [], unreadOnly: false },
                theme: 'system',
                notificationsEnabled: true,
                quietHoursStart: null,
                quietHoursEnd: null,
            }),
        );
        const shown: string[] = [];
        class FakeNotification {
            static permission = 'granted';
            onclick: (() => void) | null = null;
            constructor(title: string) {
                shown.push(title);
            }
            close(): void {}
        }
        vi.stubGlobal('Notification', FakeNotification);
        // The same headline from two sources 20 minutes apart, in different clock hours so the
        // title-per-hour dedupe keeps both and the two-source trending rule applies. Both land
        // while the other seven feeds are still in flight.
        const headline = 'Same story from two newsrooms';
        const feeds = stubFeeds({
            'bbc-world': rss(item(headline, 'https://example.com/bbc', 'Thu, 15 Oct 2026 10:50:00 GMT')),
            'nyt-world': rss(item(headline, 'https://example.com/nyt', 'Thu, 15 Oct 2026 11:10:00 GMT')),
        });
        const store = await mountStore();

        await waitFor(() => {
            expect(store().trendingIds.size).toBe(2);
        }, WAIT);
        expect(store().isRefreshing).toBe(true);
        expect(shown).toEqual([]);

        feeds.releaseAll();
        await waitFor(() => {
            expect(store().isRefreshing).toBe(false);
        }, WAIT);
        await waitFor(() => {
            expect(shown).not.toHaveLength(0);
        }, WAIT);
        expect(shown.every((title) => title === headline)).toBe(true);
    }, TEST_TIMEOUT_MS);
});
