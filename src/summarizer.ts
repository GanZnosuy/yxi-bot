import { EmbedBuilder } from 'discord.js';

export type SummaryTimeframe = '1h' | '6h' | '24h';

export const TIMEFRAME_MS: Readonly<Record<SummaryTimeframe, number>> = {
  '1h': 60 * 60 * 1_000,
  '6h': 6 * 60 * 60 * 1_000,
  '24h': 24 * 60 * 60 * 1_000,
};

export const TIMEFRAME_LABELS: Readonly<Record<SummaryTimeframe, string>> = {
  '1h': '1 giờ qua',
  '6h': '6 giờ qua',
  '24h': '24 giờ qua',
};

export const DEFAULT_MESSAGE_LIMIT = 100;
export const MIN_MESSAGE_LIMIT = 10;
export const MAX_MESSAGE_LIMIT = 300;
export const MAX_TRANSCRIPT_CHARS = 36_000;
const FETCH_BATCH_SIZE = 100;
const EMBED_DESCRIPTION_LIMIT = 4_090;
const DEFAULT_COOLDOWN_MS = 15_000;

export interface ChannelMessageLike {
  readonly id: string;
  readonly content: string;
  readonly createdTimestamp: number;
  readonly author: {
    readonly bot: boolean;
    readonly username: string;
    readonly globalName?: string | null;
  };
  readonly member?: {
    readonly displayName?: string;
  } | null;
  readonly attachments?: {
    readonly size?: number;
    values(): Iterable<{ readonly name?: string | null }>;
  };
  readonly embeds?: ReadonlyArray<{ readonly title?: string | null }>;
}

export interface MessageCollectionLike<T extends ChannelMessageLike> {
  readonly size: number;
  values(): Iterable<T>;
}

export interface MessageFetchableChannelLike<T extends ChannelMessageLike = ChannelMessageLike> {
  readonly messages: {
    fetch(options: { limit: number; before?: string }): Promise<MessageCollectionLike<T>>;
  };
}

export interface FetchedMessagesResult {
  readonly totalHumanRaw: number;
  readonly readableMessages: readonly ChannelMessageLike[];
  readonly emptyContentCount: number;
}

export interface FormattedTranscript {
  readonly transcript: string;
  readonly includedCount: number;
  readonly truncated: boolean;
}

function getMessageExtras(msg: ChannelMessageLike): string[] {
  const extras: string[] = [];
  if (msg.attachments && (msg.attachments.size ?? 0) > 0) {
    for (const att of msg.attachments.values()) {
      extras.push(`[tệp: ${att.name || 'đính kèm'}]`);
    }
  }
  if (msg.embeds && msg.embeds.length > 0) {
    for (const embed of msg.embeds) {
      if (embed.title?.trim()) {
        extras.push(`[embed: ${embed.title.trim()}]`);
      }
    }
  }
  return extras;
}

function hasReadableContent(msg: ChannelMessageLike): boolean {
  if (msg.content.trim().length > 0) {
    return true;
  }
  return getMessageExtras(msg).length > 0;
}

export async function fetchChannelMessages<T extends ChannelMessageLike>(
  channel: MessageFetchableChannelLike<T>,
  options: {
    readonly limit?: number;
    readonly timeframe?: SummaryTimeframe;
    readonly nowMs?: number;
  } = {},
): Promise<FetchedMessagesResult> {
  const targetLimit = Math.min(
    MAX_MESSAGE_LIMIT,
    Math.max(
      MIN_MESSAGE_LIMIT,
      options.limit ?? (options.timeframe ? MAX_MESSAGE_LIMIT : DEFAULT_MESSAGE_LIMIT),
    ),
  );
  const cutoffMs = options.timeframe
    ? (options.nowMs ?? Date.now()) - TIMEFRAME_MS[options.timeframe]
    : undefined;

  const collected: T[] = [];
  let beforeId: string | undefined;

  while (collected.length < targetLimit) {
    const batchSize = Math.min(FETCH_BATCH_SIZE, targetLimit - collected.length);
    const batch = await channel.messages.fetch(
      beforeId ? { limit: batchSize, before: beforeId } : { limit: batchSize },
    );
    if (batch.size === 0) {
      break;
    }

    const sortedBatch = [...batch.values()].sort(
      (a, b) => b.createdTimestamp - a.createdTimestamp,
    );

    let hitCutoff = false;
    for (const msg of sortedBatch) {
      if (cutoffMs !== undefined && msg.createdTimestamp < cutoffMs) {
        hitCutoff = true;
        break;
      }
      collected.push(msg);
      if (collected.length >= targetLimit) {
        break;
      }
    }

    beforeId = sortedBatch[sortedBatch.length - 1]?.id;
    if (hitCutoff || batch.size < batchSize || !beforeId) {
      break;
    }
  }

  const chronological = collected.reverse();
  const humanMessages = chronological.filter((msg) => !msg.author.bot);
  const candidateMessages = humanMessages.length > 0 ? humanMessages : chronological;

  let emptyContentCount = 0;
  const readableMessages: ChannelMessageLike[] = [];
  for (const msg of candidateMessages) {
    if (hasReadableContent(msg)) {
      readableMessages.push(msg);
    } else {
      emptyContentCount += 1;
    }
  }

  return {
    totalHumanRaw: candidateMessages.length,
    readableMessages,
    emptyContentCount,
  };
}

function cleanMessageText(raw: string): string {
  return raw
    .replace(/<a?:([a-zA-Z0-9_]+):\d+>/g, ':$1:')
    .replace(/\r?\n{2,}/g, '\n')
    .trim();
}

function formatTimeHHMM(timestampMs: number): string {
  const date = new Date(timestampMs);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function getAuthorLabel(msg: ChannelMessageLike): string {
  const name = msg.member?.displayName || msg.author.globalName || msg.author.username || 'Ẩn danh';
  return name.replace(/\s+/g, ' ').trim();
}

export function formatTranscript(
  messages: readonly ChannelMessageLike[],
  maxChars = MAX_TRANSCRIPT_CHARS,
): FormattedTranscript {
  const lines: string[] = [];
  for (const msg of messages) {
    const cleaned = cleanMessageText(msg.content);
    const extras = getMessageExtras(msg);
    const body = [cleaned, ...extras].filter((part) => part.length > 0).join(' ');
    if (!body) {
      continue;
    }
    lines.push(`[${formatTimeHHMM(msg.createdTimestamp)}] ${getAuthorLabel(msg)}: ${body}`);
  }

  // Keep the newest lines if total length exceeds maxChars.
  const kept: string[] = [];
  let charCount = 0;
  let truncated = false;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    const extra = kept.length > 0 ? 1 : 0;
    if (charCount + extra + line.length > maxChars) {
      truncated = true;
      break;
    }
    kept.push(line);
    charCount += extra + line.length;
  }

  kept.reverse();
  return {
    transcript: kept.join('\n'),
    includedCount: kept.length,
    truncated,
  };
}

export class ChannelCooldownTracker {
  private readonly lastUsed = new Map<string, number>();

  constructor(private readonly cooldownMs = DEFAULT_COOLDOWN_MS) {}

  check(channelId: string, nowMs = Date.now()): number {
    const prev = this.lastUsed.get(channelId);
    if (prev !== undefined) {
      const remaining = this.cooldownMs - (nowMs - prev);
      if (remaining > 0) {
        return Math.ceil(remaining / 1_000);
      }
    }
    this.lastUsed.set(channelId, nowMs);
    return 0;
  }
}

export interface SummaryEmbedParams {
  readonly channelName: string;
  readonly summary: string;
  readonly messageCount: number;
  readonly timeframeLabel?: string;
  readonly focus?: string;
  readonly truncated?: boolean;
  readonly model: string;
  readonly elapsedMs: number;
}

export function buildSummaryEmbed(params: SummaryEmbedParams): EmbedBuilder {
  const safeDescription =
    params.summary.length > EMBED_DESCRIPTION_LIMIT
      ? `${params.summary.slice(0, EMBED_DESCRIPTION_LIMIT - 3)}...`
      : params.summary;

  const footerParts = [
    `Muse AI (${params.model})`,
    `${params.messageCount} tin nhắn`,
    ...(params.timeframeLabel ? [params.timeframeLabel] : []),
    `${(params.elapsedMs / 1_000).toFixed(1)}s`,
  ];

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`📝 Tóm tắt #${params.channelName}`)
    .setDescription(safeDescription)
    .setFooter({ text: footerParts.join(' • ') })
    .setTimestamp();

  if (params.focus) {
    embed.addFields({ name: 'Trọng tâm', value: params.focus, inline: true });
  }
  if (params.truncated) {
    embed.addFields({
      name: 'Lưu ý',
      value: 'Đoạn chat quá dài nên chỉ lấy các tin nhắn mới nhất vừa giới hạn.',
      inline: false,
    });
  }

  return embed;
}
