import { EmbedBuilder } from 'discord.js';

export interface XpEntry {
  readonly xp: number;
  readonly lastChatAt: number;
  readonly dayKey?: string;
  readonly chatXpToday?: number;
  readonly voiceXpToday?: number;
  readonly streamXpToday?: number;
  readonly streamMinutes?: number;
  readonly streamXpTotal?: number;
  readonly highlightCountToday?: number;
  readonly inviteCount?: number;
  readonly inviteXpTotal?: number;
  readonly referralXpTotal?: number;
  readonly boostCount?: number;
  readonly boostXpTotal?: number;
  readonly highlightXpTotal?: number;
}

export interface CountingState {
  readonly channelId?: string;
  readonly current: number;
  readonly lastUserId?: string;
  readonly record: number;
}

export interface StarboardState {
  readonly channelId?: string;
  readonly threshold: number;
  readonly posted: Readonly<Record<string, string>>;
}

export interface InviteRecord {
  readonly inviterId: string;
  readonly joinedAt: number;
  readonly xpAwarded: number;
  readonly clawedBack: boolean;
}

export type RewardDeliveryStatus = 'pending' | 'granted' | 'dm_key';

export interface RewardClaimRecord {
  readonly level: number;
  readonly plan: string;
  readonly days: number;
  readonly label: string;
  readonly status: RewardDeliveryStatus;
  readonly unlockedAt: number;
  readonly deliveredAt?: number;
  readonly licenseKey?: string;
}

export interface VioletGuildData {
  readonly users: Readonly<Record<string, XpEntry>>;
  readonly counting: CountingState;
  readonly starboard: StarboardState;
  readonly inviteRecords?: Readonly<Record<string, InviteRecord>>;
  readonly rewards?: Readonly<Record<string, Readonly<Record<string, RewardClaimRecord>>>>;
  readonly processedEventIds?: readonly string[];
  readonly processedBoostIds?: readonly string[];
  readonly lastBoostAtByUser?: Readonly<Record<string, number>>;
}

export interface LevelRewardTier {
  readonly level: number;
  readonly days: number;
  readonly plan: string;
  readonly label: string;
}

export const LEVEL_XP_MULTIPLIER = 150;
export const CHAT_XP_AMOUNT = 3;
export const CHAT_XP_COOLDOWN_MS = 60_000;
export const DAILY_CHAT_XP_CAP = 90;
export const CHAT_SLOWMODE_SECONDS = 5;

export const VOICE_XP_PER_MINUTE = 5;
export const DAILY_VOICE_XP_CAP = 300;

export const STREAM_XP_BONUS_PER_MINUTE = 15;
export const DAILY_STREAM_XP_CAP = 900;

export const HIGHLIGHT_XP_AMOUNT = 150;
export const DAILY_HIGHLIGHT_COUNT_CAP = 3;

export const INVITE_JOIN_XP = 500;
export const INVITE_MIN_ACCOUNT_AGE_MS = 7 * 86_400_000;
export const INVITE_LEAVE_CLAWBACK_MS = 7 * 86_400_000;

export const BOOST_XP_AMOUNT = 5_000;
export const BOOST_TIER_DEDUP_MS = 15_000;
export const MAX_BOOSTS_PER_MESSAGE = 50;

export const MAX_TRACKED_IDS = 1_000;

export const REFERRAL_ORDER_XP: Readonly<Record<string, number>> = {
  PRO_7D: 1_000,
  PRO_30D: 1_500,
  PRO_90D: 2_200,
  PRO_LIFETIME: 3_000,
};

export const LEVEL_REWARDS: readonly LevelRewardTier[] = [
  { level: 10, days: 3, plan: 'PRO_3D', label: 'Pro 3 ngày' },
  { level: 15, days: 7, plan: 'PRO_7D', label: 'Pro 7 ngày' },
  { level: 30, days: 30, plan: 'PRO_30D', label: 'Pro 30 ngày' },
];

export function emptyVioletGuild(): VioletGuildData {
  return {
    users: {},
    counting: { current: 0, record: 0 },
    starboard: { threshold: 3, posted: {} },
    inviteRecords: {},
    rewards: {},
    processedEventIds: [],
    processedBoostIds: [],
    lastBoostAtByUser: {},
  };
}

export function vnDayKey(nowMs: number): string {
  const vn = new Date(nowMs + 7 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${vn.getUTCFullYear()}-${pad(vn.getUTCMonth() + 1)}-${pad(vn.getUTCDate())}`;
}

export function xpForLevel(level: number): number {
  const safe = Math.max(0, Math.floor(level));
  return LEVEL_XP_MULTIPLIER * safe * safe;
}

export function levelFromXp(xp: number): number {
  if (xp <= 0) {
    return 0;
  }
  return Math.floor(Math.sqrt(xp / LEVEL_XP_MULTIPLIER));
}

export function formatProgressBar(current: number, total: number, width = 10): string {
  if (total <= 0) {
    return '█'.repeat(width);
  }
  const ratio = Math.max(0, Math.min(1, current / total));
  const filled = Math.round(ratio * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

function normalizeEntryForDay(prev: XpEntry | undefined, day: string): XpEntry {
  const base: XpEntry = prev ?? { xp: 0, lastChatAt: 0 };
  if (base.dayKey === day) {
    return base;
  }
  return {
    ...base,
    dayKey: day,
    chatXpToday: 0,
    voiceXpToday: 0,
    streamXpToday: 0,
    highlightCountToday: 0,
  };
}

export function unlockedMilestonesBetween(oldLevel: number, newLevel: number): LevelRewardTier[] {
  if (newLevel <= oldLevel) {
    return [];
  }
  return LEVEL_REWARDS.filter((tier) => oldLevel < tier.level && newLevel >= tier.level);
}

export function ensurePendingRewards(
  data: VioletGuildData,
  userId: string,
  nowMs: number,
): { readonly next: VioletGuildData; readonly pending: readonly RewardClaimRecord[] } {
  const xp = data.users[userId]?.xp ?? 0;
  const level = levelFromXp(xp);
  const existingRewards = data.rewards ?? {};
  const userRewards: Record<string, RewardClaimRecord> = { ...(existingRewards[userId] ?? {}) };
  let added = false;

  for (const tier of LEVEL_REWARDS) {
    const key = String(tier.level);
    if (level >= tier.level && !userRewards[key]) {
      userRewards[key] = {
        level: tier.level,
        plan: tier.plan,
        days: tier.days,
        label: tier.label,
        status: 'pending',
        unlockedAt: nowMs,
      };
      added = true;
    }
  }

  const next = added
    ? { ...data, rewards: { ...existingRewards, [userId]: userRewards } }
    : data;
  const pending = Object.values(userRewards)
    .filter((r) => r.status === 'pending')
    .sort((a, b) => a.level - b.level);
  return { next, pending };
}

export function updateRewardRecord(
  data: VioletGuildData,
  userId: string,
  level: number,
  patch: Partial<Pick<RewardClaimRecord, 'status' | 'deliveredAt' | 'licenseKey'>>,
): VioletGuildData {
  const existingRewards = data.rewards ?? {};
  const userRewards = existingRewards[userId] ?? {};
  const key = String(level);
  const current = userRewards[key];
  if (!current) {
    return data;
  }
  return {
    ...data,
    rewards: {
      ...existingRewards,
      [userId]: {
        ...userRewards,
        [key]: { ...current, ...patch },
      },
    },
  };
}

function appendBounded(list: readonly string[] | undefined, value: string): string[] {
  const next = [...(list ?? []), value];
  return next.length > MAX_TRACKED_IDS ? next.slice(next.length - MAX_TRACKED_IDS) : next;
}

export interface XpAwardOutcome {
  readonly next: VioletGuildData;
  readonly awarded: boolean;
  readonly xpAdded: number;
  readonly levelUp?: number;
  readonly newMilestones: readonly LevelRewardTier[];
}

export function awardChatXp(
  data: VioletGuildData,
  userId: string,
  nowMs: number,
  amount = CHAT_XP_AMOUNT,
): XpAwardOutcome {
  const day = vnDayKey(nowMs);
  const prev = normalizeEntryForDay(data.users[userId], day);
  if (nowMs - prev.lastChatAt < CHAT_XP_COOLDOWN_MS) {
    return { next: data, awarded: false, xpAdded: 0, newMilestones: [] };
  }
  const used = prev.chatXpToday ?? 0;
  const remaining = Math.max(0, DAILY_CHAT_XP_CAP - used);
  if (remaining <= 0) {
    return { next: data, awarded: false, xpAdded: 0, newMilestones: [] };
  }
  const xpAdded = Math.min(amount, remaining);
  const oldLevel = levelFromXp(prev.xp);
  const nextXp = prev.xp + xpAdded;
  const newLevel = levelFromXp(nextXp);
  const next: VioletGuildData = {
    ...data,
    users: {
      ...data.users,
      [userId]: {
        ...prev,
        xp: nextXp,
        lastChatAt: nowMs,
        chatXpToday: used + xpAdded,
      },
    },
  };
  return {
    next,
    awarded: true,
    xpAdded,
    levelUp: newLevel > oldLevel ? newLevel : undefined,
    newMilestones: unlockedMilestonesBetween(oldLevel, newLevel),
  };
}

export function awardVoiceXp(
  data: VioletGuildData,
  userId: string,
  amount = VOICE_XP_PER_MINUTE,
  nowMs = Date.now(),
): XpAwardOutcome {
  const day = vnDayKey(nowMs);
  const prev = normalizeEntryForDay(data.users[userId], day);
  const used = prev.voiceXpToday ?? 0;
  const remaining = Math.max(0, DAILY_VOICE_XP_CAP - used);
  if (remaining <= 0) {
    return { next: data, awarded: false, xpAdded: 0, newMilestones: [] };
  }
  const xpAdded = Math.min(amount, remaining);
  const oldLevel = levelFromXp(prev.xp);
  const nextXp = prev.xp + xpAdded;
  const newLevel = levelFromXp(nextXp);
  const next: VioletGuildData = {
    ...data,
    users: {
      ...data.users,
      [userId]: {
        ...prev,
        xp: nextXp,
        voiceXpToday: used + xpAdded,
      },
    },
  };
  return {
    next,
    awarded: true,
    xpAdded,
    levelUp: newLevel > oldLevel ? newLevel : undefined,
    newMilestones: unlockedMilestonesBetween(oldLevel, newLevel),
  };
}

export function awardStreamXp(
  data: VioletGuildData,
  userId: string,
  amount = STREAM_XP_BONUS_PER_MINUTE,
  nowMs = Date.now(),
): XpAwardOutcome {
  const day = vnDayKey(nowMs);
  const prev = normalizeEntryForDay(data.users[userId], day);
  const used = prev.streamXpToday ?? 0;
  const remaining = Math.max(0, DAILY_STREAM_XP_CAP - used);
  if (remaining <= 0) {
    return { next: data, awarded: false, xpAdded: 0, newMilestones: [] };
  }
  const xpAdded = Math.min(amount, remaining);
  const oldLevel = levelFromXp(prev.xp);
  const nextXp = prev.xp + xpAdded;
  const newLevel = levelFromXp(nextXp);
  const next: VioletGuildData = {
    ...data,
    users: {
      ...data.users,
      [userId]: {
        ...prev,
        xp: nextXp,
        streamXpToday: used + xpAdded,
        streamMinutes: (prev.streamMinutes ?? 0) + 1,
        streamXpTotal: (prev.streamXpTotal ?? 0) + xpAdded,
      },
    },
  };
  return {
    next,
    awarded: true,
    xpAdded,
    levelUp: newLevel > oldLevel ? newLevel : undefined,
    newMilestones: unlockedMilestonesBetween(oldLevel, newLevel),
  };
}

export function awardHighlightXp(
  data: VioletGuildData,
  userId: string,
  nowMs: number,
  amount = HIGHLIGHT_XP_AMOUNT,
): XpAwardOutcome {
  const day = vnDayKey(nowMs);
  const prev = normalizeEntryForDay(data.users[userId], day);
  const count = prev.highlightCountToday ?? 0;
  if (count >= DAILY_HIGHLIGHT_COUNT_CAP) {
    return { next: data, awarded: false, xpAdded: 0, newMilestones: [] };
  }
  const oldLevel = levelFromXp(prev.xp);
  const nextXp = prev.xp + amount;
  const newLevel = levelFromXp(nextXp);
  const next: VioletGuildData = {
    ...data,
    users: {
      ...data.users,
      [userId]: {
        ...prev,
        xp: nextXp,
        highlightCountToday: count + 1,
        highlightXpTotal: (prev.highlightXpTotal ?? 0) + amount,
      },
    },
  };
  return {
    next,
    awarded: true,
    xpAdded: amount,
    levelUp: newLevel > oldLevel ? newLevel : undefined,
    newMilestones: unlockedMilestonesBetween(oldLevel, newLevel),
  };
}

export interface InviteJoinOutcome extends XpAwardOutcome {
  readonly status: 'awarded' | 'self_invite' | 'too_young' | 'duplicate';
}

export function recordInviteJoin(
  data: VioletGuildData,
  invitedUserId: string,
  inviterId: string,
  accountCreatedAtMs: number,
  nowMs: number,
): InviteJoinOutcome {
  if (!invitedUserId || !inviterId || invitedUserId === inviterId) {
    return { next: data, awarded: false, xpAdded: 0, newMilestones: [], status: 'self_invite' };
  }
  const existing = data.inviteRecords ?? {};
  if (existing[invitedUserId]) {
    return { next: data, awarded: false, xpAdded: 0, newMilestones: [], status: 'duplicate' };
  }
  if (nowMs - accountCreatedAtMs < INVITE_MIN_ACCOUNT_AGE_MS) {
    return { next: data, awarded: false, xpAdded: 0, newMilestones: [], status: 'too_young' };
  }
  const prev = data.users[inviterId] ?? { xp: 0, lastChatAt: 0 };
  const oldLevel = levelFromXp(prev.xp);
  const nextXp = prev.xp + INVITE_JOIN_XP;
  const newLevel = levelFromXp(nextXp);
  const next: VioletGuildData = {
    ...data,
    users: {
      ...data.users,
      [inviterId]: {
        ...prev,
        xp: nextXp,
        inviteCount: (prev.inviteCount ?? 0) + 1,
        inviteXpTotal: (prev.inviteXpTotal ?? 0) + INVITE_JOIN_XP,
      },
    },
    inviteRecords: {
      ...existing,
      [invitedUserId]: {
        inviterId,
        joinedAt: nowMs,
        xpAwarded: INVITE_JOIN_XP,
        clawedBack: false,
      },
    },
  };
  return {
    next,
    awarded: true,
    xpAdded: INVITE_JOIN_XP,
    levelUp: newLevel > oldLevel ? newLevel : undefined,
    newMilestones: unlockedMilestonesBetween(oldLevel, newLevel),
    status: 'awarded',
  };
}

export function recordInviteLeave(
  data: VioletGuildData,
  invitedUserId: string,
  nowMs: number,
): { readonly next: VioletGuildData; readonly clawedBack: boolean; readonly inviterId?: string; readonly xpRemoved: number } {
  const records = data.inviteRecords ?? {};
  const rec = records[invitedUserId];
  if (!rec || rec.clawedBack || rec.xpAwarded <= 0) {
    return { next: data, clawedBack: false, xpRemoved: 0 };
  }
  if (nowMs - rec.joinedAt >= INVITE_LEAVE_CLAWBACK_MS) {
    return { next: data, clawedBack: false, xpRemoved: 0 };
  }
  const inviter = data.users[rec.inviterId] ?? { xp: 0, lastChatAt: 0 };
  const nextXp = Math.max(0, inviter.xp - rec.xpAwarded);
  const xpRemoved = inviter.xp - nextXp;
  const next: VioletGuildData = {
    ...data,
    users: {
      ...data.users,
      [rec.inviterId]: {
        ...inviter,
        xp: nextXp,
        inviteCount: Math.max(0, (inviter.inviteCount ?? 0) - 1),
        inviteXpTotal: Math.max(0, (inviter.inviteXpTotal ?? 0) - rec.xpAwarded),
      },
    },
    inviteRecords: {
      ...records,
      [invitedUserId]: { ...rec, clawedBack: true },
    },
  };
  return { next, clawedBack: true, inviterId: rec.inviterId, xpRemoved };
}

export function applyReferralOrderEvent(
  data: VioletGuildData,
  event: {
    readonly eventId: string;
    readonly plan: string;
    readonly xp?: number;
    readonly referrerDiscordId: string;
  },
): XpAwardOutcome & { readonly duplicate: boolean } {
  const processed = data.processedEventIds ?? [];
  if (!event.eventId || !event.referrerDiscordId) {
    return { next: data, awarded: false, xpAdded: 0, newMilestones: [], duplicate: false };
  }
  if (processed.includes(event.eventId)) {
    return { next: data, awarded: false, xpAdded: 0, newMilestones: [], duplicate: true };
  }
  const fallbackXp = REFERRAL_ORDER_XP[String(event.plan || '').toUpperCase()] ?? 0;
  const xpAdded = Math.max(0, Math.floor(Number(event.xp || fallbackXp)));
  if (xpAdded <= 0) {
    return {
      next: { ...data, processedEventIds: appendBounded(processed, event.eventId) },
      awarded: false,
      xpAdded: 0,
      newMilestones: [],
      duplicate: false,
    };
  }
  const prev = data.users[event.referrerDiscordId] ?? { xp: 0, lastChatAt: 0 };
  const oldLevel = levelFromXp(prev.xp);
  const nextXp = prev.xp + xpAdded;
  const newLevel = levelFromXp(nextXp);
  const next: VioletGuildData = {
    ...data,
    users: {
      ...data.users,
      [event.referrerDiscordId]: {
        ...prev,
        xp: nextXp,
        referralXpTotal: (prev.referralXpTotal ?? 0) + xpAdded,
      },
    },
    processedEventIds: appendBounded(processed, event.eventId),
  };
  return {
    next,
    awarded: true,
    xpAdded,
    levelUp: newLevel > oldLevel ? newLevel : undefined,
    newMilestones: unlockedMilestonesBetween(oldLevel, newLevel),
    duplicate: false,
  };
}

export function awardBoostXp(
  data: VioletGuildData,
  userId: string,
  boostMessageId: string,
  boostCount: number,
  nowMs: number,
  isTierUpgrade = false,
): XpAwardOutcome & { readonly duplicate: boolean } {
  const processed = data.processedBoostIds ?? [];
  if (!userId || !boostMessageId) {
    return { next: data, awarded: false, xpAdded: 0, newMilestones: [], duplicate: false };
  }
  if (processed.includes(boostMessageId)) {
    return { next: data, awarded: false, xpAdded: 0, newMilestones: [], duplicate: true };
  }
  const lastByUser = data.lastBoostAtByUser ?? {};
  // Avoid double-counting when Discord emits both GuildBoost and GuildBoostTierN for one boost.
  if (isTierUpgrade && nowMs - (lastByUser[userId] ?? 0) < BOOST_TIER_DEDUP_MS) {
    return {
      next: { ...data, processedBoostIds: appendBounded(processed, boostMessageId) },
      awarded: false,
      xpAdded: 0,
      newMilestones: [],
      duplicate: true,
    };
  }
  const safeCount = Math.max(1, Math.min(MAX_BOOSTS_PER_MESSAGE, Math.floor(boostCount || 1)));
  const xpAdded = safeCount * BOOST_XP_AMOUNT;
  const prev = data.users[userId] ?? { xp: 0, lastChatAt: 0 };
  const oldLevel = levelFromXp(prev.xp);
  const nextXp = prev.xp + xpAdded;
  const newLevel = levelFromXp(nextXp);
  const next: VioletGuildData = {
    ...data,
    users: {
      ...data.users,
      [userId]: {
        ...prev,
        xp: nextXp,
        boostCount: (prev.boostCount ?? 0) + safeCount,
        boostXpTotal: (prev.boostXpTotal ?? 0) + xpAdded,
      },
    },
    processedBoostIds: appendBounded(processed, boostMessageId),
    lastBoostAtByUser: {
      ...lastByUser,
      [userId]: nowMs,
    },
  };
  return {
    next,
    awarded: true,
    xpAdded,
    levelUp: newLevel > oldLevel ? newLevel : undefined,
    newMilestones: unlockedMilestonesBetween(oldLevel, newLevel),
    duplicate: false,
  };
}

export interface CountingOutcome {
  readonly next: CountingState;
  readonly status: 'ignored' | 'ok' | 'double_user' | 'wrong_number';
  readonly expected: number;
}

export function processCountingMessage(
  state: CountingState,
  userId: string,
  content: string,
): CountingOutcome {
  const trimmed = content.trim();
  const expected = state.current + 1;
  if (!/^\d+$/.test(trimmed)) {
    return { next: state, status: 'ignored', expected };
  }
  const num = Number(trimmed);
  if (state.lastUserId && state.lastUserId === userId) {
    return {
      next: { ...state, current: 0, lastUserId: undefined },
      status: 'double_user',
      expected,
    };
  }
  if (num !== expected) {
    return {
      next: { ...state, current: 0, lastUserId: undefined },
      status: 'wrong_number',
      expected,
    };
  }
  return {
    next: {
      ...state,
      current: num,
      lastUserId: userId,
      record: Math.max(state.record, num),
    },
    status: 'ok',
    expected,
  };
}

export function buildRankEmbed(
  displayName: string,
  entry: XpEntry | undefined,
  rank?: number,
): EmbedBuilder {
  const xp = entry?.xp ?? 0;
  const level = levelFromXp(xp);
  const startXp = xpForLevel(level);
  const endXp = xpForLevel(level + 1);
  const progress = xp - startXp;
  const span = Math.max(1, endXp - startXp);
  const bar = formatProgressBar(progress, span, 12);
  const nextReward = LEVEL_REWARDS.find((tier) => tier.level > level);
  const rewardLine = nextReward
    ? `Quà kế tiếp: **Lv.${nextReward.level}** → **${nextReward.label}** (còn **${Math.max(0, xpForLevel(nextReward.level) - xp)}** XP)`
    : 'Quà cấp độ: **Đã mở khóa hết các mốc Pro!**';
  const statsParts = [
    entry?.streamXpTotal ? `🎬 Stream: **+${entry.streamXpTotal}** (${entry.streamMinutes ?? 0}p)` : null,
    entry?.highlightXpTotal ? `⭐ Highlight: **+${entry.highlightXpTotal}**` : null,
    entry?.inviteXpTotal ? `👥 Mời bạn: **+${entry.inviteXpTotal}** (${entry.inviteCount ?? 0})` : null,
    entry?.referralXpTotal ? `💎 Giới thiệu Pro: **+${entry.referralXpTotal}**` : null,
    entry?.boostXpTotal ? `🚀 Boost: **+${entry.boostXpTotal}** (${entry.boostCount ?? 0})` : null,
  ].filter(Boolean);

  const lines = [
    `Cấp độ: **Lv.${level}**${rank ? ` • Hạng **#${rank}**` : ''}`,
    `Tổng XP: **${xp}**`,
    `Tiến độ: \`${bar}\` (${progress}/${span})`,
    rewardLine,
  ];
  if (statsParts.length > 0) {
    lines.push(statsParts.join(' • '));
  }
  return new EmbedBuilder()
    .setColor(0x6366f1)
    .setTitle(`📘 Hồ sơ cấp độ — ${displayName}`)
    .setDescription(lines.join('\n'));
}
