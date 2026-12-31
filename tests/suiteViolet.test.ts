import { describe, expect, it } from 'vitest';
import {
  applyReferralOrderEvent,
  awardBoostXp,
  awardChatXp,
  awardHighlightXp,
  awardStreamXp,
  awardVoiceXp,
  BOOST_TIER_DEDUP_MS,
  BOOST_XP_AMOUNT,
  buildRankEmbed,
  CHAT_XP_AMOUNT,
  CHAT_XP_COOLDOWN_MS,
  DAILY_CHAT_XP_CAP,
  DAILY_HIGHLIGHT_COUNT_CAP,
  DAILY_STREAM_XP_CAP,
  DAILY_VOICE_XP_CAP,
  emptyVioletGuild,
  ensurePendingRewards,
  formatProgressBar,
  HIGHLIGHT_XP_AMOUNT,
  INVITE_JOIN_XP,
  INVITE_LEAVE_CLAWBACK_MS,
  INVITE_MIN_ACCOUNT_AGE_MS,
  levelFromXp,
  processCountingMessage,
  recordInviteJoin,
  recordInviteLeave,
  STREAM_XP_BONUS_PER_MINUTE,
  updateRewardRecord,
  VOICE_XP_PER_MINUTE,
  xpForLevel,
} from '../src/suite/violetBot.js';

describe('violetBot economy & helpers', () => {
  it('computes 150 * lv^2 curve, progress bars, and next Pro reward milestone', () => {
    expect(xpForLevel(0)).toBe(0);
    expect(xpForLevel(1)).toBe(150);
    expect(xpForLevel(10)).toBe(15_000);
    expect(xpForLevel(15)).toBe(33_750);
    expect(xpForLevel(30)).toBe(135_000);
    expect(levelFromXp(0)).toBe(0);
    expect(levelFromXp(149)).toBe(0);
    expect(levelFromXp(150)).toBe(1);
    expect(levelFromXp(15_000)).toBe(10);
    expect(formatProgressBar(50, 100, 10)).toBe('█████░░░░░');
    expect(formatProgressBar(0, 0, 5)).toBe('█████');

    const embed = buildRankEmbed(
      'An',
      { xp: 1_500, lastChatAt: 0, boostCount: 1, boostXpTotal: 5_000, inviteCount: 2, inviteXpTotal: 500 },
      1,
    ).toJSON();
    expect(embed.title).toContain('An');
    expect(embed.description).toContain('Lv.3');
    expect(embed.description).toContain('#1');
    expect(embed.description).toContain('Lv.10');
    expect(embed.description).toContain('Pro 3 ngày');
    expect(embed.description).toContain('Boost: **+5000**');

    const maxed = buildRankEmbed('An', { xp: 140_000, lastChatAt: 0 }, 1).toJSON();
    expect(maxed.description).toContain('Đã mở khóa hết');
  });

  it('enforces chat XP (3/min, 90/day cap) and voice XP (5/min, 300/day cap)', () => {
    expect(CHAT_XP_AMOUNT).toBe(3);
    expect(VOICE_XP_PER_MINUTE).toBe(5);

    let state = emptyVioletGuild();
    const baseMs = Date.UTC(2026, 11, 30, 12, 0, 0);

    const first = awardChatXp(state, 'u1', baseMs);
    expect(first.awarded).toBe(true);
    expect(first.xpAdded).toBe(3);

    const tooSoon = awardChatXp(first.next, 'u1', baseMs + CHAT_XP_COOLDOWN_MS - 1);
    expect(tooSoon.awarded).toBe(false);

    state = first.next;
    for (let i = 1; i < DAILY_CHAT_XP_CAP / CHAT_XP_AMOUNT; i += 1) {
      const r = awardChatXp(state, 'u1', baseMs + i * CHAT_XP_COOLDOWN_MS);
      expect(r.awarded).toBe(true);
      state = r.next;
    }
    expect(state.users.u1.chatXpToday).toBe(DAILY_CHAT_XP_CAP);
    expect(awardChatXp(state, 'u1', baseMs + 60 * CHAT_XP_COOLDOWN_MS).awarded).toBe(false);

    // Next VN day resets daily chat cap.
    const nextDay = awardChatXp(state, 'u1', baseMs + 86_400_000);
    expect(nextDay.awarded).toBe(true);
    expect(nextDay.next.users.u1.chatXpToday).toBe(CHAT_XP_AMOUNT);

    // Voice cap: 60 minutes * 5 XP = 300 XP/day.
    let vState = emptyVioletGuild();
    for (let i = 0; i < DAILY_VOICE_XP_CAP / VOICE_XP_PER_MINUTE; i += 1) {
      const r = awardVoiceXp(vState, 'u2', VOICE_XP_PER_MINUTE, baseMs);
      expect(r.awarded).toBe(true);
      vState = r.next;
    }
    expect(vState.users.u2.xp).toBe(DAILY_VOICE_XP_CAP);
    expect(awardVoiceXp(vState, 'u2', VOICE_XP_PER_MINUTE, baseMs).awarded).toBe(false);

    // Stream bonus XP (+15/min, 900/day cap) works independently of voice cap and resets next VN day.
    expect(STREAM_XP_BONUS_PER_MINUTE).toBe(15);
    expect(DAILY_STREAM_XP_CAP).toBe(900);
    for (let i = 0; i < DAILY_STREAM_XP_CAP / STREAM_XP_BONUS_PER_MINUTE; i += 1) {
      const r = awardStreamXp(vState, 'u2', STREAM_XP_BONUS_PER_MINUTE, baseMs);
      expect(r.awarded).toBe(true);
      vState = r.next;
    }
    expect(vState.users.u2.streamXpToday).toBe(DAILY_STREAM_XP_CAP);
    expect(vState.users.u2.streamMinutes).toBe(60);
    expect(vState.users.u2.streamXpTotal).toBe(DAILY_STREAM_XP_CAP);
    expect(vState.users.u2.xp).toBe(DAILY_VOICE_XP_CAP + DAILY_STREAM_XP_CAP);
    expect(awardStreamXp(vState, 'u2', STREAM_XP_BONUS_PER_MINUTE, baseMs).awarded).toBe(false);

    const nextDayStream = awardStreamXp(vState, 'u2', STREAM_XP_BONUS_PER_MINUTE, baseMs + 86_400_000);
    expect(nextDayStream.awarded).toBe(true);
    expect(nextDayStream.next.users.u2.streamXpToday).toBe(STREAM_XP_BONUS_PER_MINUTE);

    const streamEmbed = buildRankEmbed('Streamer', vState.users.u2, 1).toJSON();
    expect(streamEmbed.description).toContain('Stream: **+900** (60p)');
  });

  it('awards highlight XP (+150, max 3/day)', () => {
    let state = emptyVioletGuild();
    const now = Date.UTC(2026, 11, 30, 10, 0, 0);
    for (let i = 0; i < DAILY_HIGHLIGHT_COUNT_CAP; i += 1) {
      const r = awardHighlightXp(state, 'u1', now);
      expect(r.awarded).toBe(true);
      expect(r.xpAdded).toBe(HIGHLIGHT_XP_AMOUNT);
      state = r.next;
    }
    expect(state.users.u1.xp).toBe(DAILY_HIGHLIGHT_COUNT_CAP * HIGHLIGHT_XP_AMOUNT);
    expect(awardHighlightXp(state, 'u1', now).awarded).toBe(false);
  });

  it('tracks invite join anti-abuse and 7-day leave clawback without revoking rewards', () => {
    expect(INVITE_JOIN_XP).toBe(500);
    const now = Date.UTC(2026, 11, 30, 10, 0, 0);
    const oldAcc = now - INVITE_MIN_ACCOUNT_AGE_MS - 1_000;
    const youngAcc = now - INVITE_MIN_ACCOUNT_AGE_MS + 60_000;
    const base = emptyVioletGuild();

    expect(recordInviteJoin(base, 'u1', 'u1', oldAcc, now).status).toBe('self_invite');
    expect(recordInviteJoin(base, 'u2', 'u1', youngAcc, now).status).toBe('too_young');

    const joined = recordInviteJoin(base, 'u2', 'u1', oldAcc, now);
    expect(joined.status).toBe('awarded');
    expect(joined.next.users.u1.xp).toBe(500);

    // Duplicate join (leave & rejoin) blocked permanently.
    expect(recordInviteJoin(joined.next, 'u2', 'u1', oldAcc, now + 86_400_000).status).toBe('duplicate');

    // Leaving after 7d keeps XP.
    expect(recordInviteLeave(joined.next, 'u2', now + INVITE_LEAVE_CLAWBACK_MS).clawedBack).toBe(false);

    // Leaving within 7d claws back 500 XP cleanly.
    const left = recordInviteLeave(joined.next, 'u2', now + 60_000);
    expect(left.clawedBack).toBe(true);
    expect(left.xpRemoved).toBe(INVITE_JOIN_XP);
    expect(left.next.users.u1.xp).toBe(0);
    expect(recordInviteLeave(left.next, 'u2', now + 120_000).clawedBack).toBe(false);
  });

  it('applies AutoQuest referral order XP idempotently and unlocks Lv.10/15/30 rewards', () => {
    let state = emptyVioletGuild();
    const r1 = applyReferralOrderEvent(state, { eventId: 'o1', plan: 'PRO_7D', referrerDiscordId: 'u1' });
    expect(r1.xpAdded).toBe(1_000);
    state = r1.next;

    const dup = applyReferralOrderEvent(state, { eventId: 'o1', plan: 'PRO_7D', referrerDiscordId: 'u1' });
    expect(dup.duplicate).toBe(true);
    expect(dup.awarded).toBe(false);

    for (let i = 0; i < 4; i += 1) {
      state = applyReferralOrderEvent(state, { eventId: `life-${i}`, plan: 'PRO_LIFETIME', referrerDiscordId: 'u1' }).next;
    }
    state = applyReferralOrderEvent(state, { eventId: 'p30', plan: 'PRO_30D', referrerDiscordId: 'u1' }).next;
    state = applyReferralOrderEvent(state, { eventId: 'p90', plan: 'PRO_90D', referrerDiscordId: 'u1' }).next;
    // 1000 + 12000 + 1500 + 2200 = 16700 XP => Lv.10 unlocked (Pro 3 ngày).
    expect(state.users.u1.xp).toBe(16_700);
    expect(levelFromXp(state.users.u1.xp)).toBe(10);

    const ensured = ensurePendingRewards(state, 'u1', 123_456);
    expect(ensured.pending.map((p) => [p.level, p.days])).toEqual([[10, 3]]);

    const marked = updateRewardRecord(ensured.next, 'u1', 10, { status: 'granted', deliveredAt: 123_999 });
    expect(marked.rewards?.u1['10'].status).toBe('granted');
  });

  it('awards 5,000 XP per Discord server boost and deduplicates tier-upgrade system messages', () => {
    expect(BOOST_XP_AMOUNT).toBe(5_000);
    let state = emptyVioletGuild();
    const now = Date.UTC(2026, 11, 30, 14, 0, 0);

    const b1 = awardBoostXp(state, 'u1', 'msg-1', 1, now, false);
    expect(b1.awarded).toBe(true);
    expect(b1.xpAdded).toBe(5_000);
    state = b1.next;

    // Duplicate message ID ignored.
    expect(awardBoostXp(state, 'u1', 'msg-1', 1, now + 1_000, false).duplicate).toBe(true);

    // Tier upgrade message emitted right after GuildBoost for same user ignored.
    const tierDup = awardBoostXp(state, 'u1', 'msg-tier', 1, now + 2_000, true);
    expect(tierDup.awarded).toBe(false);
    expect(tierDup.duplicate).toBe(true);
    state = tierDup.next;

    // Multi-boost message (x2) awards 10,000 XP -> reaches 15,000 XP => Lv.10!
    const b2 = awardBoostXp(state, 'u1', 'msg-2', 2, now + BOOST_TIER_DEDUP_MS + 1_000, false);
    expect(b2.awarded).toBe(true);
    expect(b2.xpAdded).toBe(10_000);
    expect(b2.next.users.u1.xp).toBe(15_000);
    expect(b2.levelUp).toBe(10);
    expect(b2.newMilestones.map((m) => m.level)).toEqual([10]);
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
