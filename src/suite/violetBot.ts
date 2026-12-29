import {
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Message,
} from 'discord.js';
import { registerBotGlobalCommands, syncBotAvatarOnce } from './avatarSync.js';
import { readJsonFile, writeJsonFileAtomic } from './jsonStore.js';

export interface XpEntry {
  readonly xp: number;
  readonly lastChatAt: number;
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

export interface VioletGuildData {
  readonly users: Readonly<Record<string, XpEntry>>;
  readonly counting: CountingState;
  readonly starboard: StarboardState;
}

type VioletDb = Readonly<Record<string, VioletGuildData>>;

export const CHAT_XP_COOLDOWN_MS = 60_000;
export const VOICE_XP_PER_MINUTE = 10;

export function emptyVioletGuild(): VioletGuildData {
  return {
    users: {},
    counting: { current: 0, record: 0 },
    starboard: { threshold: 3, posted: {} },
  };
}

export function xpForLevel(level: number): number {
  const safe = Math.max(0, Math.floor(level));
  return 100 * safe * safe;
}

export function levelFromXp(xp: number): number {
  if (xp <= 0) {
    return 0;
  }
  return Math.floor(Math.sqrt(xp / 100));
}

export function formatProgressBar(current: number, total: number, width = 10): string {
  if (total <= 0) {
    return '█'.repeat(width);
  }
  const ratio = Math.max(0, Math.min(1, current / total));
  const filled = Math.round(ratio * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

export function awardChatXp(
  data: VioletGuildData,
  userId: string,
  nowMs: number,
  amount = 15,
): { readonly next: VioletGuildData; readonly awarded: boolean; readonly levelUp?: number } {
  const prev = data.users[userId] ?? { xp: 0, lastChatAt: 0 };
  if (nowMs - prev.lastChatAt < CHAT_XP_COOLDOWN_MS) {
    return { next: data, awarded: false };
  }
  const oldLevel = levelFromXp(prev.xp);
  const nextXp = prev.xp + amount;
  const newLevel = levelFromXp(nextXp);
  return {
    next: {
      ...data,
      users: {
        ...data.users,
        [userId]: { xp: nextXp, lastChatAt: nowMs },
      },
    },
    awarded: true,
    levelUp: newLevel > oldLevel ? newLevel : undefined,
  };
}

export function awardVoiceXp(
  data: VioletGuildData,
  userId: string,
  amount = VOICE_XP_PER_MINUTE,
): VioletGuildData {
  const prev = data.users[userId] ?? { xp: 0, lastChatAt: 0 };
  return {
    ...data,
    users: {
      ...data.users,
      [userId]: { ...prev, xp: prev.xp + amount },
    },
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

export function buildRankEmbed(displayName: string, xp: number, rank?: number): EmbedBuilder {
  const level = levelFromXp(xp);
  const startXp = xpForLevel(level);
  const endXp = xpForLevel(level + 1);
  const progress = xp - startXp;
  const span = Math.max(1, endXp - startXp);
  const bar = formatProgressBar(progress, span, 12);
  return new EmbedBuilder()
    .setColor(0x6366f1)
    .setTitle(`📘 Hồ sơ cấp độ — ${displayName}`)
    .setDescription(
      [
        `Cấp độ: **Lv.${level}**${rank ? ` • Hạng **#${rank}**` : ''}`,
        `Tổng XP: **${xp}**`,
        `Tiến độ: \`${bar}\` (${progress}/${span})`,
      ].join('\n'),
    );
}

export const violetCommandDefinitions = [
  new SlashCommandBuilder()
    .setName('rank')
    .setDescription('Xem cấp độ chat & voice của bạn hoặc người khác')
    .addUserOption((opt) => opt.setName('nguoi').setDescription('Thành viên muốn xem')),
  new SlashCommandBuilder().setName('top').setDescription('Bảng xếp hạng XP cao nhất server'),
  new SlashCommandBuilder()
    .setName('clip')
    .setDescription('Ghim clip / tin nhắn nổi bật (Starboard ⭐/🔥)')
    .addSubcommand((sub) =>
      sub
        .setName('setup')
        .setDescription('Cài kênh lưu highlight')
        .addChannelOption((opt) =>
          opt
            .setName('kenh')
            .setDescription('Kênh lưu clip nổi bật')
            .addChannelTypes(ChannelType.GuildText)
            .setRequired(true),
        )
        .addIntegerOption((opt) =>
          opt.setName('nguong').setDescription('Số react ⭐/🔥 tối thiểu (mặc định 3)').setMinValue(1).setMaxValue(20),
        ),
    )
    .addSubcommand((sub) => sub.setName('top').setDescription('Xem số highlight đã lưu')),
  new SlashCommandBuilder()
    .setName('dem')
    .setDescription('Minigame đếm số nối tiếp 1 → 2 → 3...')
    .addSubcommand((sub) =>
      sub
        .setName('setup')
        .setDescription('Đặt kênh đếm số')
        .addChannelOption((opt) =>
          opt
            .setName('kenh')
            .setDescription('Kênh văn bản dùng để đếm số')
            .addChannelTypes(ChannelType.GuildText)
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) => sub.setName('trang_thai').setDescription('Xem số hiện tại và kỷ lục')),
  new SlashCommandBuilder()
    .setName('thu')
    .setDescription('Gửi 1 bức thư đẹp phong cách Violet')
    .addSubcommand((sub) =>
      sub
        .setName('gui')
        .setDescription('Gửi thư cho 1 thành viên hoặc cả kênh')
        .addStringOption((opt) =>
          opt.setName('noi_dung').setDescription('Lời nhắn trong thư').setRequired(true).setMaxLength(1000),
        )
        .addUserOption((opt) => opt.setName('nguoi_nhan').setDescription('Người nhận thư (tùy chọn)'))
        .addBooleanOption((opt) => opt.setName('an_danh').setDescription('true = giấu tên người gửi')),
    ),
].map((b) => b.toJSON());

const STAR_EMOJIS = new Set(['⭐', '🔥']);

export interface VioletBotOptions {
  readonly token: string;
  readonly dataFile: string;
  readonly avatarPath: string;
  readonly avatarStatePath: string;
  readonly guildId?: string;
}

export async function startVioletBot(opts: VioletBotOptions): Promise<{ name: string; stop(): void }> {
  let db: VioletDb = readJsonFile<VioletDb>(opts.dataFile, {});
  const getGuild = (guildId: string): VioletGuildData => db[guildId] ?? emptyVioletGuild();
  const saveGuild = (guildId: string, next: VioletGuildData) => {
    db = { ...db, [guildId]: next };
    writeJsonFileAtomic(opts.dataFile, db);
  };

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Message, Partials.Channel, Partials.Reaction],
  });

  // Periodic voice XP award every 60s for active non-bot members not self-deafened.
  const voiceXpTimer = setInterval(() => {
    for (const guild of client.guilds.cache.values()) {
      let gData = getGuild(guild.id);
      let changed = false;
      for (const state of guild.voiceStates.cache.values()) {
        if (!state.channelId || state.selfDeaf || state.member?.user.bot) {
          continue;
        }
        gData = awardVoiceXp(gData, state.id);
        changed = true;
      }
      if (changed) {
        saveGuild(guild.id, gData);
      }
    }
  }, 60_000);
  voiceXpTimer.unref();

  const handleMessage = async (message: Message) => {
    if (!message.guildId || message.author.bot) {
      return;
    }
    const guildId = message.guildId;
    const gData = getGuild(guildId);

    // Counting channel handler.
    if (gData.counting.channelId && message.channelId === gData.counting.channelId) {
      const outcome = processCountingMessage(gData.counting, message.author.id, message.content);
      if (outcome.status !== 'ignored') {
        saveGuild(guildId, { ...gData, counting: outcome.next });
        if (outcome.status === 'ok') {
          await message.react('✅').catch(() => {});
        } else {
          await message.react('❌').catch(() => {});
          const reason =
            outcome.status === 'double_user'
              ? 'không được đếm 2 số liên tiếp'
              : `số tiếp theo phải là **${outcome.expected}**`;
          await message.reply(`💔 <@${message.author.id}> làm đứt chuỗi (${reason}). Đếm lại từ **1** nhé!`).catch(() => {});
        }
      }
    }

    // Chat XP handler.
    const latest = getGuild(guildId);
    const xpRes = awardChatXp(latest, message.author.id, Date.now());
    if (xpRes.awarded) {
      saveGuild(guildId, xpRes.next);
      if (xpRes.levelUp && message.channel.isSendable()) {
        await message.channel
          .send(`✨ Chúc mừng <@${message.author.id}> đã lên **Lv.${xpRes.levelUp}**!`)
          .catch(() => {});
      }
    }
  };

  const handleSlash = async (interaction: ChatInputCommandInteraction) => {
    if (!interaction.guildId || !interaction.guild) {
      await interaction.reply({ content: 'Chỉ dùng trong server Discord.', flags: MessageFlags.Ephemeral });
      return;
    }
    const guildId = interaction.guildId;
    const gData = getGuild(guildId);

    if (interaction.commandName === 'rank') {
      const target = interaction.options.getUser('nguoi') ?? interaction.user;
      const sorted = Object.entries(gData.users).sort((a, b) => b[1].xp - a[1].xp);
      const rankIdx = sorted.findIndex(([id]) => id === target.id);
      const xp = gData.users[target.id]?.xp ?? 0;
      await interaction.reply({
        embeds: [buildRankEmbed(target.displayName, xp, rankIdx >= 0 ? rankIdx + 1 : undefined)],
      });
      return;
    }

    if (interaction.commandName === 'top') {
      const sorted = Object.entries(gData.users)
        .sort((a, b) => b[1].xp - a[1].xp)
        .slice(0, 10);
      if (sorted.length === 0) {
        await interaction.reply('Chưa có dữ liệu XP nào.');
        return;
      }
      const embed = new EmbedBuilder()
        .setColor(0x6366f1)
        .setTitle('🏆 Bảng xếp hạng XP')
        .setDescription(
          sorted
            .map(([id, entry], i) => `**#${i + 1}** <@${id}> — **Lv.${levelFromXp(entry.xp)}** (${entry.xp} XP)`)
            .join('\n'),
        );
      await interaction.reply({ embeds: [embed] });
      return;
    }

    if (interaction.commandName === 'clip') {
      const sub = interaction.options.getSubcommand();
      if (sub === 'setup') {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels)) {
          await interaction.reply({ content: '⚠️ Cần quyền **Manage Channels**.', flags: MessageFlags.Ephemeral });
          return;
        }
        const ch = interaction.options.getChannel('kenh', true);
        const threshold = interaction.options.getInteger('nguong') ?? 3;
        saveGuild(guildId, {
          ...gData,
          starboard: { ...gData.starboard, channelId: ch.id, threshold },
        });
        await interaction.reply(`✅ Đã cài Starboard tại <#${ch.id}> (ngưỡng **${threshold}** ⭐/🔥).`);
        return;
      }
      const count = Object.keys(gData.starboard.posted).length;
      await interaction.reply(
        gData.starboard.channelId
          ? `⭐ Đã lưu **${count}** highlight tại <#${gData.starboard.channelId}> (ngưỡng ${gData.starboard.threshold}).`
          : 'Chưa cài kênh Starboard. Dùng `/clip setup`.',
      );
      return;
    }

    if (interaction.commandName === 'dem') {
      const sub = interaction.options.getSubcommand();
      if (sub === 'setup') {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels)) {
          await interaction.reply({ content: '⚠️ Cần quyền **Manage Channels**.', flags: MessageFlags.Ephemeral });
          return;
        }
        const ch = interaction.options.getChannel('kenh', true);
        saveGuild(guildId, {
          ...gData,
          counting: { ...gData.counting, channelId: ch.id, current: 0, lastUserId: undefined },
        });
        await interaction.reply(`✅ Đã đặt <#${ch.id}> làm kênh đếm số. Bắt đầu từ **1**!`);
        return;
      }
      await interaction.reply(
        `🔢 Hiện tại: **${gData.counting.current}** • Kỷ lục: **${gData.counting.record}**${gData.counting.channelId ? ` • Kênh: <#${gData.counting.channelId}>` : ''}`,
      );
      return;
    }

    if (interaction.commandName === 'thu') {
      const content = interaction.options.getString('noi_dung', true).trim();
      const recipient = interaction.options.getUser('nguoi_nhan');
      const anon = interaction.options.getBoolean('an_danh') ?? false;
      const embed = new EmbedBuilder()
        .setColor(0x8b5cf6)
        .setTitle('💌 Thư từ Búp bê Ghi chép Tự động')
        .setDescription(content)
        .addFields(
          { name: 'Người nhận', value: recipient ? `<@${recipient.id}>` : 'Mọi người', inline: true },
          { name: 'Người gửi', value: anon ? '_Ẩn danh_' : `<@${interaction.user.id}>`, inline: true },
        )
        .setFooter({ text: 'Violet Evergarden' })
        .setTimestamp();
      await interaction.reply({
        content: recipient ? `<@${recipient.id}>, bạn có 1 bức thư mới!` : undefined,
        embeds: [embed],
      });
    }
  };

  client.once(Events.ClientReady, async (readyClient) => {
    console.log(`[violet] Online as ${readyClient.user.tag}`);
    void syncBotAvatarOnce(readyClient, 'violet', opts.avatarPath, opts.avatarStatePath);
    try {
      await registerBotGlobalCommands(
        opts.token,
        readyClient.user.id,
        violetCommandDefinitions,
        opts.guildId,
      );
      console.log(`[violet] Registered ${violetCommandDefinitions.length} global slash commands.`);
    } catch (error) {
      console.warn('[violet] Command register failed:', error instanceof Error ? error.message : error);
    }
  });

  client.on(Events.MessageCreate, (message) => {
    void handleMessage(message).catch((error) => {
      console.error('[violet] Message error:', error);
    });
  });

  client.on(Events.MessageReactionAdd, async (reaction) => {
    try {
      if (reaction.partial) {
        await reaction.fetch();
      }
      const emojiName = reaction.emoji.name ?? '';
      if (!STAR_EMOJIS.has(emojiName)) {
        return;
      }
      const msg = reaction.message.partial ? await reaction.message.fetch() : reaction.message;
      const guildId = msg.guildId;
      if (!guildId) {
        return;
      }
      const gData = getGuild(guildId);
      const sb = gData.starboard;
      if (!sb.channelId || sb.posted[msg.id] || (reaction.count ?? 0) < sb.threshold) {
        return;
      }
      const targetCh = client.channels.cache.get(sb.channelId);
      if (!targetCh || !targetCh.isSendable()) {
        return;
      }
      const embed = new EmbedBuilder()
        .setColor(0xfbbf24)
        .setAuthor({
          name: msg.author?.displayName ?? 'Thành viên',
          iconURL: msg.author?.displayAvatarURL(),
        })
        .setDescription(msg.content?.trim() || '_[Đính kèm media]_')
        .addFields({ name: 'Nguồn', value: `[Đi tới tin nhắn](${msg.url})` })
        .setFooter({ text: `${emojiName} ${reaction.count ?? sb.threshold}` })
        .setTimestamp(msg.createdAt);
      const firstImage = msg.attachments.find((a) => a.contentType?.startsWith('image/'));
      if (firstImage) {
        embed.setImage(firstImage.url);
      }
      const posted = await targetCh.send({ embeds: [embed] });
      saveGuild(guildId, {
        ...gData,
        starboard: { ...sb, posted: { ...sb.posted, [msg.id]: posted.id } },
      });
    } catch (error) {
      console.warn('[violet] Starboard error:', error instanceof Error ? error.message : error);
    }
  });

  client.on(Events.InteractionCreate, (interaction) => {
    if (interaction.isChatInputCommand()) {
      void handleSlash(interaction).catch((error) => {
        console.error('[violet] Slash error:', error);
      });
    }
  });

  await client.login(opts.token);
  return {
    name: 'violet',
    stop: () => {
      clearInterval(voiceXpTimer);
      client.destroy();
    },
  };
}
