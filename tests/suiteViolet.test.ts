import { describe, expect, it } from 'vitest';
import {
  awardChatXp,
  awardVoiceXp,
  buildRankEmbed,
  CHAT_XP_COOLDOWN_MS,
  emptyVioletGuild,
  formatProgressBar,
  levelFromXp,
  processCountingMessage,
  xpForLevel,
} from '../src/suite/violetBot.js';

describe('violetBot helpers', () => {
  it('computes XP levels and progress bars deterministically', () => {
    expect(xpForLevel(0)).toBe(0);
    expect(xpForLevel(1)).toBe(100);
    expect(xpForLevel(2)).toBe(400);
    expect(levelFromXp(0)).toBe(0);
    expect(levelFromXp(99)).toBe(0);
    expect(levelFromXp(100)).toBe(1);
    expect(levelFromXp(450)).toBe(2);
    expect(formatProgressBar(50, 100, 10)).toBe('█████░░░░░');
    expect(formatProgressBar(0, 0, 5)).toBe('█████');

    const embed = buildRankEmbed('An', 150, 1).toJSON();
    expect(embed.title).toContain('An');
    expect(embed.description).toContain('Lv.1');
    expect(embed.description).toContain('#1');
  });

  it('enforces chat XP cooldown, detects level-up, and awards voice XP', () => {
    const start = emptyVioletGuild();
    const first = awardChatXp(start, 'u1', 100_000, 100);
    expect(first.awarded).toBe(true);
    expect(first.levelUp).toBe(1);

    const tooSoon = awardChatXp(first.next, 'u1', 100_000 + CHAT_XP_COOLDOWN_MS - 1, 50);
    expect(tooSoon.awarded).toBe(false);

    const voiced = awardVoiceXp(first.next, 'u1', 25);
    expect(voiced.users.u1.xp).toBe(125);
  });

  it('runs counting game rules (ignore text, increment, record, double user, wrong number)', () => {
    const init = { channelId: 'c1', current: 0, record: 0 };

    const ignored = processCountingMessage(init, 'u1', 'hello world');
    expect(ignored.status).toBe('ignored');

    const ok1 = processCountingMessage(init, 'u1', '1');
    expect(ok1.status).toBe('ok');
    expect(ok1.next).toMatchObject({ current: 1, lastUserId: 'u1', record: 1 });

    const ok2 = processCountingMessage(ok1.next, 'u2', '2');
    expect(ok2.status).toBe('ok');
    expect(ok2.next).toMatchObject({ current: 2, lastUserId: 'u2', record: 2 });

    const dbl = processCountingMessage(ok2.next, 'u2', '3');
    expect(dbl.status).toBe('double_user');
    expect(dbl.next).toMatchObject({ current: 0, lastUserId: undefined, record: 2 });

    const wrong = processCountingMessage(ok2.next, 'u3', '5');
    expect(wrong.status).toBe('wrong_number');
    expect(wrong.expected).toBe(3);
    expect(wrong.next).toMatchObject({ current: 0, record: 2 });
  });
});
