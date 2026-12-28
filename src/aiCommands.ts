import { existsSync } from 'node:fs';
import {
  AttachmentBuilder,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { AiMode } from './config.js';
import { summarizeWithMuse, type MuseConfig } from './museClient.js';
import {
  askMuseChat,
  extractImageRequestFromChat,
  fetchAttachmentAsDataUrl,
  generateImageSmart,
  generateVideoWithMuse,
  type ImageSize,
} from './museMedia.js';
import {
  ChannelCooldownTracker,
  MAX_MESSAGE_LIMIT,
  MIN_MESSAGE_LIMIT,
  TIMEFRAME_LABELS,
  buildSummaryEmbed,
  fetchChannelMessages,
  formatTranscript,
  type SummaryTimeframe,
} from './summarizer.js';

const summaryCooldowns = new ChannelCooldownTracker(15_000);
const imageCooldowns = new ChannelCooldownTracker(20_000);
const videoCooldowns = new ChannelCooldownTracker(45_000);
const chatCooldowns = new ChannelCooldownTracker(10_000);

const PROGRESS_EDIT_THROTTLE_MS = 6_000;
const MAX_VIDEO_UPLOAD_BYTES = 24 * 1024 * 1024;
const MAX_EMBED_DESC = 4_090;
export const LOCAL_WORKER_WAIT_MS = 900;
export const AI_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'tomtat',
  'taoanh',
  'taovideo',
  'hoi',
]);

export interface AiCommandOptions {
  readonly aiMode?: AiMode;
  readonly waitMs?: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isAlreadyAcknowledgedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (code === 40060 || code === '40060' || code === 10062 || code === '10062') {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /already been acknowledged|unknown interaction/i.test(message);
}

export function hasConfiguredAiKey(
  museConfig: Pick<MuseConfig, 'apiKey' | 'apiKeyFile'>,
): boolean {
  if (museConfig.apiKey?.trim()) {
    return true;
  }
  return Boolean(museConfig.apiKeyFile && existsSync(museConfig.apiKeyFile));
}

async function safeDeferReply(
  interaction: ChatInputCommandInteraction,
  ephemeral = false,
): Promise<boolean> {
  try {
    await interaction.deferReply(ephemeral ? { flags: MessageFlags.Ephemeral } : {});
    return true;
  } catch (error) {
    if (isAlreadyAcknowledgedError(error)) {
      return false;
    }
    throw error;
  }
}

async function replyWhenLocalOffline(
  interaction: ChatInputCommandInteraction,
  waitMs: number,
): Promise<void> {
  if (waitMs > 0) {
    await delay(waitMs);
  }
  if (interaction.replied || interaction.deferred) {
    return;
  }
  try {
    await interaction.reply({
      content: '💤 Máy tính đang tắt nên Muse AI tạm nghỉ. Voice Tawa vẫn hoạt động 24/7!',
      flags: MessageFlags.Ephemeral,
    });
  } catch (error) {
    if (!isAlreadyAcknowledgedError(error)) {
      throw error;
    }
  }
}

const SIZE_LABELS: Readonly<Record<ImageSize, string>> = {
  '1024x1024': 'Vuông 1:1',
  '1024x1792': 'Dọc 9:16',
  '1792x1024': 'Ngang 16:9',
};

export const aiCommandBuilders = [
  new SlashCommandBuilder()
    .setName('tomtat')
    .setDescription('Tóm tắt tin nhắn gần đây trong kênh hiện tại bằng Muse AI')
    .addIntegerOption((opt) =>
      opt
        .setName('so_tin')
        .setDescription('Số tin nhắn gần nhất (mặc định 100, tối đa 300)')
        .setRequired(false)
        .setMinValue(MIN_MESSAGE_LIMIT)
        .setMaxValue(MAX_MESSAGE_LIMIT),
    )
    .addStringOption((opt) =>
      opt
        .setName('khung_gio')
        .setDescription('Giới hạn trong khung giờ gần đây')
        .setRequired(false)
        .addChoices(
          { name: '⏱️ 1 giờ qua', value: '1h' },
          { name: '🕒 6 giờ qua', value: '6h' },
          { name: '📅 24 giờ qua', value: '24h' },
        ),
    )
    .addStringOption((opt) =>
      opt
        .setName('yeu_cau')
        .setDescription('Trọng tâm cần tóm tắt (vd: lịch hẹn, quyết định, link...)')
        .setRequired(false)
        .setMaxLength(160),
    )
    .addBooleanOption((opt) =>
      opt
        .setName('cong_khai')
        .setDescription('true = đăng công khai ra kênh, false = chỉ mình bạn thấy (mặc định)')
        .setRequired(false),
    ),
  new SlashCommandBuilder()
    .setName('taoanh')
    .setDescription('Tạo hoặc chỉnh sửa ảnh bằng Muse AI')
    .addStringOption((opt) =>
      opt
        .setName('mo_ta')
        .setDescription('Mô tả bức ảnh bạn muốn tạo')
        .setRequired(true)
        .setMaxLength(1000),
    )
    .addStringOption((opt) =>
      opt
        .setName('ti_le')
        .setDescription('Tỉ lệ khung hình (mặc định 1:1)')
        .setRequired(false)
        .addChoices(
          { name: '⬜ Vuông 1:1 (1024x1024)', value: '1024x1024' },
          { name: '📱 Dọc 9:16 (1024x1792)', value: '1024x1792' },
          { name: '🖼️ Ngang 16:9 (1792x1024)', value: '1792x1024' },
        ),
    )
    .addAttachmentOption((opt) =>
      opt
        .setName('anh_mau')
        .setDescription('Ảnh mẫu để AI biến đổi / chỉnh sửa theo mô tả (tùy chọn)')
        .setRequired(false),
    )
    .addBooleanOption((opt) =>
      opt
        .setName('tach_nen')
        .setDescription('true = tự động tách nền trong suốt (PNG)')
        .setRequired(false),
    ),
  new SlashCommandBuilder()
    .setName('taovideo')
    .setDescription('Tạo video ngắn bằng Muse AI từ chữ hoặc ảnh đầu')
    .addStringOption((opt) =>
      opt
        .setName('mo_ta')
        .setDescription('Mô tả cảnh video bạn muốn tạo')
        .setRequired(true)
        .setMaxLength(1000),
    )
    .addAttachmentOption((opt) =>
      opt
        .setName('anh_dau')
        .setDescription('Ảnh khung đầu tiên để AI tạo chuyển động (tùy chọn)')
        .setRequired(false),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('thoi_luong')
        .setDescription('Độ dài video (tùy chọn)')
        .setRequired(false)
        .addChoices(
          { name: '5 giây', value: 5 },
          { name: '8 giây', value: 8 },
          { name: '10 giây', value: 10 },
        ),
    ),
  new SlashCommandBuilder()
    .setName('hoi')
    .setDescription('Hỏi đáp nhanh hoặc phân tích ảnh bằng Muse AI')
    .addStringOption((opt) =>
      opt
        .setName('cau_hoi')
        .setDescription('Câu hỏi bạn muốn gửi cho Yxi')
        .setRequired(true)
        .setMaxLength(1500),
    )
    .addAttachmentOption((opt) =>
      opt
        .setName('anh')
        .setDescription('Đính kèm ảnh để AI xem và trả lời (tùy chọn)')
        .setRequired(false),
    )
    .addBooleanOption((opt) =>
      opt
        .setName('rieng_tu')
        .setDescription('true = chỉ mình bạn thấy câu trả lời')
        .setRequired(false),
    ),
];

export async function handleAiCommand(
  interaction: ChatInputCommandInteraction,
  museConfig: MuseConfig | undefined,
  discordClientId: string | undefined,
  options: AiCommandOptions = {},
): Promise<boolean> {
  const name = interaction.commandName;
  if (!AI_COMMAND_NAMES.has(name)) {
    return false;
  }
  if (!museConfig) {
    await interaction.reply({
      content: '⚠️ Tính năng Muse AI chưa được cấu hình.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  const aiMode = options.aiMode ?? 'auto';
  if (aiMode === 'disabled') {
    try {
      await interaction.reply({
        content: '💤 Tính năng AI hiện đang tắt. Voice Tawa vẫn hoạt động 24/7!',
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      if (!isAlreadyAcknowledgedError(error)) {
        throw error;
      }
    }
    return true;
  }
  if (aiMode === 'local_only' || (aiMode === 'auto' && !hasConfiguredAiKey(museConfig))) {
    await replyWhenLocalOffline(interaction, options.waitMs ?? LOCAL_WORKER_WAIT_MS);
    return true;
  }

  if (name === 'tomtat') {
    await runSummarize(interaction, museConfig, discordClientId);
  } else if (name === 'taoanh') {
    await runGenerateImage(interaction, museConfig);
  } else if (name === 'taovideo') {
    await runGenerateVideo(interaction, museConfig);
  } else {
    await runAskMuse(interaction, museConfig);
  }
  return true;
}

async function runSummarize(
  interaction: ChatInputCommandInteraction,
  museConfig: MuseConfig,
  discordClientId?: string,
): Promise<void> {
  const channel = interaction.channel;
  if (!channel || !channel.isTextBased() || !('messages' in channel)) {
    await interaction.reply({
      content: '⚠️ Chỉ dùng `/tomtat` trong kênh văn bản hoặc thread.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const me = interaction.guild?.members.me;
  if (me && 'permissionsFor' in channel) {
    const perms = channel.permissionsFor(me);
    if (
      !perms?.has(PermissionFlagsBits.ViewChannel) ||
      !perms?.has(PermissionFlagsBits.ReadMessageHistory)
    ) {
      await interaction.reply({
        content: '⚠️ Bot thiếu quyền **View Channel** hoặc **Read Message History** trong kênh này.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
  }

  const waitSec = summaryCooldowns.check(channel.id);
  if (waitSec > 0) {
    await interaction.reply({
      content: `⏳ Kênh này vừa được tóm tắt. Vui lòng đợi **${waitSec}s** rồi thử lại.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const limit = interaction.options.getInteger('so_tin') ?? undefined;
  const timeframe = (interaction.options.getString('khung_gio') as SummaryTimeframe | null) ?? undefined;
  const focus = interaction.options.getString('yeu_cau')?.trim() || undefined;
  const isPublic = interaction.options.getBoolean('cong_khai') ?? false;
  const channelName = 'name' in channel && typeof channel.name === 'string' ? channel.name : 'kenh';

  if (!(await safeDeferReply(interaction, !isPublic))) {
    return;
  }

  try {
    const fetched = await fetchChannelMessages(channel, { limit, timeframe });
    if (fetched.totalHumanRaw === 0) {
      await interaction.editReply('Không tìm thấy tin nhắn nào trong phạm vi đã chọn.');
      return;
    }
    if (fetched.readableMessages.length === 0 && fetched.emptyContentCount > 0) {
      const portalUrl = discordClientId
        ? `https://discord.com/developers/applications/${discordClientId}/bot`
        : 'https://discord.com/developers/applications';
      await interaction.editReply(
        `⚠️ Discord chưa cấp quyền đọc nội dung tin nhắn cho bot.\nHãy vào ${portalUrl} → mục **Bot** → bật **Message Content Intent** → **Save Changes** rồi thử lại.`,
      );
      return;
    }

    const formatted = formatTranscript(fetched.readableMessages);
    if (!formatted.transcript) {
      await interaction.editReply('Không có nội dung văn bản nào để tóm tắt.');
      return;
    }

    const timeframeLabel = timeframe ? TIMEFRAME_LABELS[timeframe] : undefined;
    const result = await summarizeWithMuse(
      formatted.transcript,
      {
        channelName,
        messageCount: formatted.includedCount,
        timeframeLabel,
        focus,
        truncated: formatted.truncated,
      },
      museConfig,
    );

    const embed = buildSummaryEmbed({
      channelName,
      summary: result.summary,
      messageCount: formatted.includedCount,
      timeframeLabel,
      focus,
      truncated: formatted.truncated,
      model: result.model,
      elapsedMs: result.elapsedMs,
    });
    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[Guild ${interaction.guildId}] Summarize error:`, msg);
    await interaction.editReply(`❌ Không thể tóm tắt lúc này: ${msg}`);
  }
}

async function runGenerateImage(
  interaction: ChatInputCommandInteraction,
  museConfig: MuseConfig,
): Promise<void> {
  const waitSec = imageCooldowns.check(interaction.user.id);
  if (waitSec > 0) {
    await interaction.reply({
      content: `⏳ Bạn vừa tạo ảnh. Vui lòng đợi **${waitSec}s** rồi thử lại.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const prompt = interaction.options.getString('mo_ta', true).trim();
  const size = (interaction.options.getString('ti_le') as ImageSize | null) ?? '1024x1024';
  const refAttachment = interaction.options.getAttachment('anh_mau');
  const transparent = interaction.options.getBoolean('tach_nen') ?? false;

  if (!(await safeDeferReply(interaction))) {
    return;
  }
  await interaction.editReply(`🎨 Đang chuẩn bị vẽ ảnh... (${SIZE_LABELS[size]}${transparent ? ' • Tách nền' : ''})`);

  let lastEditAt = Date.now();
  try {
    const referenceImageDataUrl = refAttachment
      ? await fetchAttachmentAsDataUrl(refAttachment.url)
      : undefined;

    const media = await generateImageSmart(
      {
        prompt,
        size,
        background: transparent ? 'transparent' : 'auto',
        referenceImageDataUrl,
      },
      museConfig,
      {
        onStatus: (statusText) => {
          lastEditAt = Date.now();
          void interaction.editReply(statusText).catch(() => {});
        },
        onProgress: (progress) => {
          const now = Date.now();
          if (progress > 0 && now - lastEditAt >= PROGRESS_EDIT_THROTTLE_MS) {
            lastEditAt = now;
            void interaction.editReply(`🎨 Đang tạo ảnh... **${progress}%**`).catch(() => {});
          }
        },
      },
    );

    const file = new AttachmentBuilder(media.buffer, { name: media.filename });
    const embed = new EmbedBuilder()
      .setColor(0xec4899)
      .setTitle('🎨 Ảnh tạo bởi Yxi • Muse AI')
      .setDescription(prompt.length > 500 ? `${prompt.slice(0, 497)}...` : prompt)
      .setImage(`attachment://${media.filename}`)
      .setFooter({
        text: `${media.model} • ${SIZE_LABELS[size]}${transparent ? ' • PNG trong suốt' : ''} • ${(media.elapsedMs / 1000).toFixed(1)}s`,
      })
      .setTimestamp();

    await interaction.editReply({ content: '', embeds: [embed], files: [file] });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[Guild ${interaction.guildId}] Image gen error:`, msg);
    await interaction.editReply(`❌ Không thể tạo ảnh lúc này: ${msg}`);
  }
}

async function runGenerateVideo(
  interaction: ChatInputCommandInteraction,
  museConfig: MuseConfig,
): Promise<void> {
  const waitSec = videoCooldowns.check(interaction.user.id);
  if (waitSec > 0) {
    await interaction.reply({
      content: `⏳ Bạn vừa tạo video. Vui lòng đợi **${waitSec}s** rồi thử lại.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const prompt = interaction.options.getString('mo_ta', true).trim();
  const firstFrame = interaction.options.getAttachment('anh_dau');
  const duration = interaction.options.getInteger('thoi_luong') ?? undefined;

  if (!(await safeDeferReply(interaction))) {
    return;
  }
  await interaction.editReply('🎬 Đang gửi yêu cầu tạo video (có thể mất 30–120s)...');

  let lastEditAt = Date.now();
  try {
    const firstFrameDataUrl = firstFrame
      ? await fetchAttachmentAsDataUrl(firstFrame.url)
      : undefined;

    const media = await generateVideoWithMuse(
      { prompt, duration, firstFrameDataUrl },
      museConfig,
      {
        onProgress: (progress) => {
          const now = Date.now();
          if (progress > 0 && now - lastEditAt >= PROGRESS_EDIT_THROTTLE_MS) {
            lastEditAt = now;
            void interaction.editReply(`🎬 Đang tạo video... **${progress}%**`).catch(() => {});
          }
        },
      },
    );

    if (media.buffer.length > MAX_VIDEO_UPLOAD_BYTES) {
      await interaction.editReply(
        `⚠️ Video đã tạo xong nhưng nặng **${(media.buffer.length / (1024 * 1024)).toFixed(1)} MB**, vượt giới hạn upload Discord.`,
      );
      return;
    }

    const file = new AttachmentBuilder(media.buffer, { name: media.filename });
    const shortPrompt = prompt.length > 400 ? `${prompt.slice(0, 397)}...` : prompt;
    await interaction.editReply({
      content: `🎬 **Video tạo bởi Yxi • Muse AI** (${(media.elapsedMs / 1000).toFixed(1)}s)\n> ${shortPrompt}`,
      files: [file],
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[Guild ${interaction.guildId}] Video gen error:`, msg);
    await interaction.editReply(`❌ Không thể tạo video lúc này: ${msg}`);
  }
}

async function runAskMuse(
  interaction: ChatInputCommandInteraction,
  museConfig: MuseConfig,
): Promise<void> {
  const waitSec = chatCooldowns.check(interaction.user.id);
  if (waitSec > 0) {
    await interaction.reply({
      content: `⏳ Vui lòng đợi **${waitSec}s** trước khi hỏi tiếp.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const question = interaction.options.getString('cau_hoi', true).trim();
  const imageAttachment = interaction.options.getAttachment('anh');
  const isPrivate = interaction.options.getBoolean('rieng_tu') ?? false;

  if (!(await safeDeferReply(interaction, isPrivate))) {
    return;
  }

  try {
    const imageDataUrl = imageAttachment
      ? await fetchAttachmentAsDataUrl(imageAttachment.url)
      : undefined;

    const imagePrompt = extractImageRequestFromChat(question);
    if (imagePrompt) {
      await interaction.editReply('🎨 Đang vẽ ảnh theo yêu cầu...');
      const media = await generateImageSmart(
        {
          prompt: imagePrompt,
          size: '1024x1024',
          referenceImageDataUrl: imageDataUrl,
        },
        museConfig,
        {
          onStatus: (statusText) => {
            void interaction.editReply(statusText).catch(() => {});
          },
        },
      );
      const file = new AttachmentBuilder(media.buffer, { name: media.filename });
      const embed = new EmbedBuilder()
        .setColor(0xec4899)
        .setTitle('🎨 Ảnh tạo bởi Yxi • Muse AI')
        .setDescription(question.length > 500 ? `${question.slice(0, 497)}...` : question)
        .setImage(`attachment://${media.filename}`)
        .setFooter({
          text: `${media.model} • Vuông 1:1 • ${(media.elapsedMs / 1000).toFixed(1)}s`,
        })
        .setTimestamp();
      await interaction.editReply({ content: '', embeds: [embed], files: [file] });
      return;
    }

    const result = await askMuseChat(question, museConfig, { imageDataUrl });
    const desc =
      result.answer.length > MAX_EMBED_DESC
        ? `${result.answer.slice(0, MAX_EMBED_DESC - 3)}...`
        : result.answer;

    const embed = new EmbedBuilder()
      .setColor(0x06b6d4)
      .setTitle('🤖 Yxi • Muse AI')
      .setDescription(desc)
      .addFields({
        name: 'Câu hỏi',
        value: question.length > 300 ? `${question.slice(0, 297)}...` : question,
      })
      .setFooter({ text: `${result.model} • ${(result.elapsedMs / 1000).toFixed(1)}s` })
      .setTimestamp();

    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[Guild ${interaction.guildId}] Ask Muse error:`, msg);
    await interaction.editReply(`❌ Không thể trả lời lúc này: ${msg}`);
  }
}
