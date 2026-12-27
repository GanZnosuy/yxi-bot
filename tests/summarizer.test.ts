import { describe, expect, it, vi } from 'vitest';
import {
  ChannelCooldownTracker,
  buildSummaryEmbed,
  fetchChannelMessages,
  formatTranscript,
  type ChannelMessageLike,
  type MessageFetchableChannelLike,
} from '../src/summarizer.js';

function makeMsg(
  id: string,
  content: string,
  ts: number,
  options: { bot?: boolean; author?: string; attachments?: string[]; embedTitle?: string } = {},
): ChannelMessageLike {
  return {
    id,
    content,
    createdTimestamp: ts,
    author: {
      bot: options.bot ?? false,
      username: options.author ?? 'user',
    },
    member: { displayName: options.author ?? 'user' },
    attachments: options.attachments
      ? {
          size: options.attachments.length,
          values: () => options.attachments!.map((name) => ({ name })),
        }
      : undefined,
    embeds: options.embedTitle ? [{ title: options.embedTitle }] : [],
  };
}

function makeFakeChannel(all: ChannelMessageLike[]): MessageFetchableChannelLike {
  const ordered = [...all].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
  return {
    messages: {
      fetch: vi.fn(async ({ limit, before }: { limit: number; before?: string }) => {
        let start = 0;
        if (before) {
          const idx = ordered.findIndex((m) => m.id === before);
          start = idx >= 0 ? idx + 1 : ordered.length;
        }
        const slice = ordered.slice(start, start + limit);
        return {
          size: slice.length,
          values: () => slice[Symbol.iterator](),
        };
      }),
    },
  };
}

describe('summarizer', () => {
  it('paginates across >100 messages and stops cleanly at timeframe cutoff', async () => {
    const now = 1_700_000_000_000;
    const msgs: ChannelMessageLike[] = [];
    for (let i = 0; i < 130; i += 1) {
      msgs.push(makeMsg(`m${i}`, `Tin ${i}`, now - i * 30_000, { author: 'An' }));
    }
    // Add one bot message inside timeframe (should be excluded)
    msgs.push(makeMsg('bot1', 'Bot noise', now - 10_000, { bot: true, author: 'Bot' }));

    const ch = makeFakeChannel(msgs);
    const all120 = await fetchChannelMessages(ch, { limit: 120, nowMs: now });
    expect(all120.totalHumanRaw).toBe(119);
    expect(all120.readableMessages).toHaveLength(119);
    expect(all120.emptyContentCount).toBe(0);
    // Chronological order: oldest first
    expect(all120.readableMessages[0].content).toBe('Tin 118');
    expect(all120.readableMessages.at(-1)?.content).toBe('Tin 0');

    const last1h = await fetchChannelMessages(ch, { timeframe: '1h', nowMs: now });
    expect(last1h.readableMessages.length).toBe(121);
    expect(last1h.readableMessages.length).toBeLessThan(130);
  });

  it('detects empty content when Message Content Intent is disabled', async () => {
    const now = 1_700_000_000_000;
    const ch = makeFakeChannel([
      makeMsg('a', '', now - 1_000, { author: 'An' }),
      makeMsg('b', '   ', now - 2_000, { author: 'Binh' }),
    ]);
    const res = await fetchChannelMessages(ch, { limit: 10, nowMs: now });
    expect(res.totalHumanRaw).toBe(2);
    expect(res.readableMessages).toHaveLength(0);
    expect(res.emptyContentCount).toBe(2);
  });

  it('formats transcript cleanly, handles attachments/embeds, and truncates keeping newest', () => {
    const now = new Date('2026-12-27T14:30:00Z').getTime();
    const msgs = [
      makeMsg('1', 'Cũ rồi <a:wave:123456>\n\n\nxin chào', now - 60_000, { author: 'An' }),
      makeMsg('2', '', now - 30_000, { author: 'Binh', attachments: ['anh.png'], embedTitle: 'Link' }),
      makeMsg('3', 'Tin mới nhất chốt 20h nhé', now, { author: 'Chi' }),
    ];

    const full = formatTranscript(msgs, 5_000);
    expect(full.truncated).toBe(false);
    expect(full.includedCount).toBe(3);
    expect(full.transcript).toContain(':wave:');
    expect(full.transcript).toContain('[tệp: anh.png]');
    expect(full.transcript).toContain('[embed: Link]');

    const short = formatTranscript(msgs, 45);
    expect(short.truncated).toBe(true);
    expect(short.includedCount).toBe(1);
    expect(short.transcript).toContain('Tin mới nhất chốt 20h nhé');
  });

  it('enforces per-channel cooldown and builds safe summary embed', () => {
    const tracker = new ChannelCooldownTracker(15_000);
    expect(tracker.check('ch1', 1_000)).toBe(0);
    expect(tracker.check('ch1', 5_000)).toBe(11);
    expect(tracker.check('ch2', 5_000)).toBe(0);
    expect(tracker.check('ch1', 16_001)).toBe(0);

    const embed = buildSummaryEmbed({
      channelName: 'chung',
      summary: 'A'.repeat(4500),
      messageCount: 50,
      timeframeLabel: '6 giờ qua',
      focus: 'lịch hẹn',
      truncated: true,
      model: 'muse-spark-1.3',
      elapsedMs: 3200,
    }).toJSON();
    expect(embed.title).toContain('#chung');
    expect(embed.description?.length).toBeLessThanOrEqual(4090);
    expect(embed.description?.endsWith('...')).toBe(true);
    expect(embed.footer?.text).toContain('muse-spark-1.3');
    expect(embed.footer?.text).toContain('50 tin nhắn');
    expect(embed.fields?.length).toBe(2);
  });
});
