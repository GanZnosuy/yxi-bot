import {
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  MessageType,
  Partials,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Guild,
  type Message,
  type TextChannel,
} from 'discord.js';
import { registerBotGlobalCommands, syncBotAvatarOnce } from './avatarSync.js';
import { IdqhClient } from './idqhClient.js';
import { readJsonFile, writeJsonFileAtomic } from './jsonStore.js';
import {
  applyReferralOrderEvent,
  awardBoostXp,
  awardChatXp,
  awardHighlightXp,
  awardStreamXp,
  awardVoiceXp,
  BOOST_XP_AMOUNT,
  buildRankEmbed,
  CHAT_SLOWMODE_SECONDS,
  CHAT_XP_AMOUNT,
  DAILY_CHAT_XP_CAP,
  DAILY_HIGHLIGHT_COUNT_CAP,
  DAILY_STREAM_XP_CAP,
  DAILY_VOICE_XP_CAP,
  emptyVioletGuild,
  ensurePendingRewards,
  HIGHLIGHT_XP_AMOUNT,
  INVITE_JOIN_XP,
  LEVEL_REWARDS,
  levelFromXp,
  processCountingMessage,
  recordInviteJoin,
  recordInviteLeave,
  REFERRAL_ORDER_XP,
  STREAM_XP_BONUS_PER_MINUTE,
  updateRewardRecord,
  VOICE_XP_PER_MINUTE,
  type RewardClaimRecord,
  type VioletGuildData,
} from './violetEconomy.js';

export * from './violetEconomy.js';

type VioletDb = Readonly<Record<string, VioletGuildData>>;

const STAR_EMOJIS = new Set(['⭐', '🔥']);
const BOOST_MESSAGE_TYPES = new Set<MessageType>([
  MessageType.GuildBoost,
  MessageType.GuildBoostTier1,
  MessageType.GuildBoostTier2,
  MessageType.GuildBoostTier3,
]);
const BOOST_TIER_TYPES = new Set<MessageType>([
  MessageType.GuildBoostTier1,
  MessageType.GuildBoostTier2,
  MessageType.GuildBoostTier3,
]);
const IDQH_POLL_INTERVAL_MS = 60_000;

export const violetCommandDefinitions = [
  new SlashCommandBuilder()
    .setName('rank')
    .setDescription('Xem cấp độ, XP và mốc quà Pro tiếp theo')
    .addUserOption((opt) => opt.setName('nguoi').setDescription('Thành viên muốn xem')),
  new SlashCommandBuilder().setName('top').setDescription('Bảng xếp hạng XP cao nhất server'),
  new SlashCommandBuilder()
    .setName('moi')
    .setDescription('Lấy mã mời giảm giá REF-XXXXXX và xem bảng điểm XP'),
  new SlashCommandBuilder()
    .setName('qua')
    .setDescription('Xem tiến độ & nhận lại quà Pro (Lv.10 / Lv.15 / Lv.30)'),
  new SlashCommandBuilder()
    .setName('slowmode')
    .setDescription('Bật chế độ chậm chống spam chat (mặc định 5s/tin)')
    .addIntegerOption((opt) =>
      opt
        .setName('giay')
        .setDescription('Số giây giữa 2 tin nhắn (0 = tắt, mặc định 5)')
        .setMinValue(0)
        .setMaxValue(21_600),
    )
    .addChannelOption((opt) =>
      opt
        .setName('kenh')
        .setDescription('Kênh áp dụng (bỏ trống = kênh hiện tại)')
        .addChannelTypes(ChannelType.GuildText),
    )
    .addBooleanOption((opt) =>
      opt.setName('tat_ca').setDescription('true = áp dụng cho toàn bộ kênh chữ trong server'),
    ),
  new SlashCommandBuilder()
    .setName('clip')
    .setDescription('Ghim clip / tin nhắn nổi bật (Starboard ⭐/🔥, +150 XP)')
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
          opt
            .setName('nguong')
            .setDescription('Số react ⭐/🔥 tối thiểu (mặc định 3)')
            .setMinValue(1)
            .setMaxValue(20),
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
          opt
            .setName('noi_dung')
            .setDescription('Lời nhắn trong thư')
            .setRequired(true)
            .setMaxLength(1000),
        )
        .addUserOption((opt) => opt.setName('nguoi_nhan').setDescription('Người nhận thư (tùy chọn)'))
        .addBooleanOption((opt) => opt.setName('an_danh').setDescription('true = giấu tên người gửi')),
    ),
].map((b) => b.toJSON());

export interface VioletBotOptions {
  readonly token: string;
  readonly dataFile: string;
  readonly avatarPath: string;
  readonly avatarStatePath: string;
  readonly guildId?: string;
  readonly idqhWorkerUrl?: string;
  readonly idqhAdminApiKey?: string;
}

function parseBoostCount(content: string): number {
  const parsed = Number.parseInt(content.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function formatRewardLine(tier: { readonly level: number; readonly label: string }, rec?: RewardClaimRecord): string {
  if (!rec) {
    return `• **Lv.${tier.level}** → **${tier.label}**: 🔒 Chưa mở khóa`;
  }
  if (rec.status === 'granted') {
    return `• **Lv.${tier.level}** → **${tier.label}**: ✅ Đã cộng thẳng vào tài khoản Discord`;
  }
  if (rec.status === 'dm_key') {
    return `• **Lv.${tier.level}** → **${tier.label}**: 📩 Đã gửi key 1 lần qua DM`;
  }
  return `• **Lv.${tier.level}** → **${tier.label}**: ⏳ Đang chờ phát (gõ \`/qua\` để nhận)`;
}

function createVioletClient(includeMembersIntent: boolean): Client {
  const intents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.MessageContent,
  ];
  if (includeMembersIntent) {
    intents.push(GatewayIntentBits.GuildMembers);
  }
  return new Client({
    intents,
    partials: [Partials.Message, Partials.Channel, Partials.Reaction],
  });
}

function isDisallowedIntentError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /disallowed intent/i.test(msg);
}

export async function startVioletBot(opts: VioletBotOptions): Promise<{ name: string; stop(): void }> {
  let db: VioletDb = readJsonFile<VioletDb>(opts.dataFile, {});
  const getGuild = (guildId: string): VioletGuildData => db[guildId] ?? emptyVioletGuild();
  const saveGuild = (guildId: string, next: VioletGuildData) => {
    db = { ...db, [guildId]: next };
    writeJsonFileAtomic(opts.dataFile, db);
  };

  const idqhClient =
    opts.idqhWorkerUrl && opts.idqhAdminApiKey
      ? new IdqhClient({ baseUrl: opts.idqhWorkerUrl, adminApiKey: opts.idqhAdminApiKey })
      : null;

  const inviteCache = new Map<string, Map<string, { readonly uses: number; readonly inviterId?: string }>>();
  let client!: Client;
  let pollingXp = false;

  const cacheGuildInvites = async (guild: Guild) => {
    try {
      const invites = await guild.invites.fetch();
      const map = new Map<string, { readonly uses: number; readonly inviterId?: string }>();
      for (const inv of invites.values()) {
        map.set(inv.code, { uses: inv.uses ?? 0, inviterId: inv.inviterId ?? undefined });
      }
      inviteCache.set(guild.id, map);
    } catch {
      // Missing Manage Guild permission or invites disabled; ignore cleanly.
    }
  };

  const announceText = async (guildId: string, content: string, preferredChannelId?: string) => {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) {
      return;
    }
    const candidates = [
      preferredChannelId ? guild.channels.cache.get(preferredChannelId) : undefined,
      guild.systemChannel ?? undefined,
    ];
    for (const ch of candidates) {
      if (ch && ch.isSendable()) {
        await ch.send(content).catch(() => {});
        return;
      }
    }
  };

  const fulfillUserRewards = async (
    guildId: string,
    userId: string,
    notifyChannelId?: string,
  ): Promise<RewardClaimRecord[]> => {
    const ensured = ensurePendingRewards(getGuild(guildId), userId, Date.now());
    if (ensured.next !== getGuild(guildId)) {
      saveGuild(guildId, ensured.next);
    }
    if (ensured.pending.length === 0) {
      return [];
    }

    const user = await client.users.fetch(userId).catch(() => null);
    const results: RewardClaimRecord[] = [];

    for (const reward of ensured.pending) {
      if (!idqhClient) {
        results.push(reward);
        continue;
      }
      try {
        const grant = await idqhClient.grantProByDiscord(userId, reward.days, reward.plan);
        if (grant.status === 'granted') {
          const updated = updateRewardRecord(getGuild(guildId), userId, reward.level, {
            status: 'granted',
            deliveredAt: Date.now(),
          });
          saveGuild(guildId, updated);
          const rec = updated.rewards?.[userId]?.[String(reward.level)];
          if (rec) results.push(rec);
          const msg = `🎁 Chúc mừng <@${userId}> đạt **Lv.${reward.level}**! Đã tự động cộng **${reward.label}** vào tài khoản AutoQuest Pro liên kết Discord của bạn.`;
          if (user) {
            await user.send(msg).catch(() => announceText(guildId, msg, notifyChannelId));
          } else {
            await announceText(guildId, msg, notifyChannelId);
          }
          continue;
        }

        // Not linked to a Discord account on IDQH yet -> issue single-use key once and DM it.
        let licenseKey = reward.licenseKey;
        if (!licenseKey) {
          const issued = await idqhClient.issueVoucherKey(reward.days, reward.plan);
          licenseKey = issued.licenseKey;
          saveGuild(
            guildId,
            updateRewardRecord(getGuild(guildId), userId, reward.level, { licenseKey }),
          );
        }

        let dmDelivered = false;
        if (user) {
          try {
            await user.send(
              [
                `🎁 **Quà lên cấp Lv.${reward.level} — ${reward.label} (AutoQuest Pro)**`,
                'Tài khoản Discord này chưa liên kết trên web IDQH nên mình gửi **key 1 lần** để bạn nhập trực tiếp:',
                `\`\`\`text\n${licenseKey}\n\`\`\``,
                'Hoặc đăng nhập Discord trên web để các mốc sau tự cộng thẳng vào tài khoản!',
              ].join('\n'),
            );
            dmDelivered = true;
          } catch {
            dmDelivered = false;
          }
        }

        if (dmDelivered) {
          const updated = updateRewardRecord(getGuild(guildId), userId, reward.level, {
            status: 'dm_key',
            deliveredAt: Date.now(),
            licenseKey,
          });
          saveGuild(guildId, updated);
          const rec = updated.rewards?.[userId]?.[String(reward.level)];
          if (rec) results.push(rec);
        } else {
          const rec = getGuild(guildId).rewards?.[userId]?.[String(reward.level)];
          if (rec) results.push(rec);
          await announceText(
            guildId,
            `🎁 <@${userId}> đã mở khóa **${reward.label}** (Lv.${reward.level}) nhưng đang khóa DM. Gõ \`/qua\` để nhận key riêng tư nhé!`,
            notifyChannelId,
          );
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.warn(`[violet] Reward delivery failed (Lv.${reward.level}): ${msg}`);
        const rec = getGuild(guildId).rewards?.[userId]?.[String(reward.level)];
        if (rec) results.push(rec);
      }
    }
    return results;
  };

  const pollIdqhXpEvents = async () => {
    if (!idqhClient || pollingXp) {
      return;
    }
    pollingXp = true;
    try {
      const events = await idqhClient.fetchPendingXpEvents();
      if (events.length === 0) {
        return;
      }
      const targetGuildId = opts.guildId ?? client.guilds.cache.first()?.id;
      if (!targetGuildId) {
        return;
      }
      const ackIds: string[] = [];
      for (const ev of events) {
        if (!ev.eventId || !ev.referrerDiscordId) {
          continue;
        }
        const outcome = applyReferralOrderEvent(getGuild(targetGuildId), ev);
        if (outcome.duplicate) {
          ackIds.push(ev.eventId);
          continue;
        }
        saveGuild(targetGuildId, outcome.next);
        ackIds.push(ev.eventId);
        if (outcome.awarded) {
          const lvNote = outcome.levelUp ? ` → lên **Lv.${outcome.levelUp}**!` : '';
          await announceText(
            targetGuildId,
            `💎 <@${ev.referrerDiscordId}> vừa nhận **+${outcome.xpAdded} XP** từ đơn giới thiệu **${ev.plan}**${lvNote}`,
          );
          if (outcome.newMilestones.length > 0) {
            await fulfillUserRewards(targetGuildId, ev.referrerDiscordId);
          }
        }
      }
      if (ackIds.length > 0) {
        await idqhClient.ackXpEvents(ackIds);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.warn(`[violet] IDQH XP poll skipped: ${msg}`);
    } finally {
      pollingXp = false;
    }
  };

  const voiceXpTimer = setInterval(() => {
    const now = Date.now();
    for (const guild of client.guilds.cache.values()) {
      let gData = getGuild(guild.id);
      let changed = false;
      const leveled: Array<{ readonly userId: string; readonly hasMilestone: boolean }> = [];
      const humanCounts = new Map<string, number>();
      for (const state of guild.voiceStates.cache.values()) {
        if (!state.channelId || state.member?.user.bot) {
          continue;
        }
        humanCounts.set(state.channelId, (humanCounts.get(state.channelId) ?? 0) + 1);
      }
      for (const state of guild.voiceStates.cache.values()) {
        if (!state.channelId || state.selfDeaf || state.member?.user.bot) {
          continue;
        }
        let userHasMilestone = false;
        let userLeveled = false;
        const outcome = awardVoiceXp(gData, state.id, VOICE_XP_PER_MINUTE, now);
        if (outcome.awarded) {
          gData = outcome.next;
          changed = true;
          userLeveled = Boolean(outcome.levelUp);
          userHasMilestone = outcome.newMilestones.length > 0;
        }
        if (state.streaming && (humanCounts.get(state.channelId) ?? 0) >= 2) {
          const streamOutcome = awardStreamXp(gData, state.id, STREAM_XP_BONUS_PER_MINUTE, now);
          if (streamOutcome.awarded) {
            gData = streamOutcome.next;
            changed = true;
            userLeveled = userLeveled || Boolean(streamOutcome.levelUp);
            userHasMilestone = userHasMilestone || streamOutcome.newMilestones.length > 0;
          }
        }
        if (userLeveled || userHasMilestone) {
          leveled.push({ userId: state.id, hasMilestone: userHasMilestone });
        }
      }
      if (changed) {
        saveGuild(guild.id, gData);
        for (const item of leveled) {
          if (item.hasMilestone) {
            void fulfillUserRewards(guild.id, item.userId);
          }
        }
      }
    }
  }, 60_000);
  voiceXpTimer.unref();

  const xpPollTimer = idqhClient
    ? setInterval(() => {
        void pollIdqhXpEvents();
      }, IDQH_POLL_INTERVAL_MS)
    : null;
  xpPollTimer?.unref();

  const handleMessage = async (message: Message) => {
    if (!message.guildId) {
      return;
    }
    const guildId = message.guildId;

    // Server boost XP (+5,000 XP per boost) — handled before bot/chat checks.
    if (BOOST_MESSAGE_TYPES.has(message.type)) {
      if (!message.author.bot) {
        const count = parseBoostCount(message.content);
        const isTier = BOOST_TIER_TYPES.has(message.type);
        const boostRes = awardBoostXp(
          getGuild(guildId),
          message.author.id,
          message.id,
          count,
          Date.now(),
          isTier,
        );
        if (boostRes.awarded) {
          saveGuild(guildId, boostRes.next);
          const lvNote = boostRes.levelUp ? ` và lên **Lv.${boostRes.levelUp}**!` : '!';
          if (message.channel.isSendable()) {
            await message.channel
              .send(
                `🚀 Cảm ơn <@${message.author.id}> đã boost server! Nhận **+${boostRes.xpAdded} XP**${lvNote}`,
              )
              .catch(() => {});
          }
          if (boostRes.newMilestones.length > 0) {
            await fulfillUserRewards(guildId, message.author.id, message.channelId);
          }
        } else if (boostRes.next !== getGuild(guildId)) {
          saveGuild(guildId, boostRes.next);
        }
      }
      return;
    }

    if (message.author.bot) {
      return;
    }

    const gData = getGuild(guildId);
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
          await message
            .reply(`💔 <@${message.author.id}> làm đứt chuỗi (${reason}). Đếm lại từ **1** nhé!`)
            .catch(() => {});
        }
      }
    }

    const latest = getGuild(guildId);
    const xpRes = awardChatXp(latest, message.author.id, Date.now());
    if (xpRes.awarded) {
      saveGuild(guildId, xpRes.next);
      if (xpRes.levelUp && message.channel.isSendable()) {
        await message.channel
          .send(`✨ Chúc mừng <@${message.author.id}> đã lên **Lv.${xpRes.levelUp}**!`)
          .catch(() => {});
      }
      if (xpRes.newMilestones.length > 0) {
        await fulfillUserRewards(guildId, message.author.id, message.channelId);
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
      await interaction.reply({
        embeds: [
          buildRankEmbed(
            target.displayName,
            gData.users[target.id],
            rankIdx >= 0 ? rankIdx + 1 : undefined,
          ),
        ],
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
            .map(
              ([id, entry], i) =>
                `**#${i + 1}** <@${id}> — **Lv.${levelFromXp(entry.xp)}** (${entry.xp} XP)`,
            )
            .join('\n'),
        );
      await interaction.reply({ embeds: [embed] });
      return;
    }

    if (interaction.commandName === 'moi') {
      const lines = [
        '**Bảng điểm XP server:**',
        `• Chat: **+${CHAT_XP_AMOUNT} XP / phút** (tối đa ${DAILY_CHAT_XP_CAP}/ngày, slowmode ${CHAT_SLOWMODE_SECONDS}s)`,
        `• Voice: **+${VOICE_XP_PER_MINUTE} XP / phút** (tối đa ${DAILY_VOICE_XP_CAP}/ngày)`,
        `• Stream (share màn hình ≥2 người): **+${STREAM_XP_BONUS_PER_MINUTE} XP / phút bonus** (tổng ${VOICE_XP_PER_MINUTE + STREAM_XP_BONUS_PER_MINUTE} XP/phút, tối đa ${DAILY_STREAM_XP_CAP} bonus/ngày)`,
        `• Highlight ⭐/🔥: **+${HIGHLIGHT_XP_AMOUNT} XP / tin** (tối đa ${DAILY_HIGHLIGHT_COUNT_CAP}/ngày)`,
        `• Mời bạn vào server: **+${INVITE_JOIN_XP} XP / bạn** (nick ≥ 7 ngày, rời < 7 ngày bị trừ)`,
        `• Boost server: **+${BOOST_XP_AMOUNT.toLocaleString('vi-VN')} XP / lần boost**`,
        `• Mời bạn mua AutoQuest Pro: 7 ngày **+${REFERRAL_ORDER_XP.PRO_7D}** • 30 ngày **+${REFERRAL_ORDER_XP.PRO_30D}** • 90 ngày **+${REFERRAL_ORDER_XP.PRO_90D}** • Trọn đời **+${REFERRAL_ORDER_XP.PRO_LIFETIME}** XP`,
      ];

      if (!idqhClient) {
        await interaction.reply({
          content: [
            ...lines,
            '',
            '⚠️ Chưa kết nối `IDQH_WORKER_URL` / `IDQH_ADMIN_API_KEY` để lấy mã giảm giá `REF-XXXXXX`.',
          ].join('\n'),
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const ref = await idqhClient.getOrCreateReferralByDiscord(
          interaction.user.id,
          interaction.user.displayName,
        );
        const embed = new EmbedBuilder()
          .setColor(0x10b981)
          .setTitle('🎟️ Mã mời giảm giá AutoQuest Pro của bạn')
          .setDescription(
            [
              `Mã mời: **\`${ref.code}\`**`,
              `Link mua tự áp mã: ${ref.shareUrl}`,
              `Hoặc mua ngay trong Discord: \`/mua goi:PRO_30D ma_moi:${ref.code}\``,
              `Tiến độ mốc thưởng cũ: **${ref.progressInCycle}/${ref.nextMilestone}** bạn mua (mỗi 5 bạn tặng thêm +${ref.rewardDaysPerMilestone} ngày Pro)`,
              '',
              `**Giảm giá cho bạn bè:** 7d -${ref.discounts.PRO_7D?.toLocaleString('vi-VN') ?? 1000}đ • 30d -${ref.discounts.PRO_30D?.toLocaleString('vi-VN') ?? 2000}đ • 90d -${ref.discounts.PRO_90D?.toLocaleString('vi-VN') ?? 3000}đ • Vĩnh viễn -${ref.discounts.PRO_LIFETIME?.toLocaleString('vi-VN') ?? 5000}đ`,
              '',
              ...lines,
            ].join('\n'),
          );
        await interaction.editReply({ embeds: [embed] });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        await interaction.editReply(`⚠️ Không lấy được mã mời lúc này: ${msg}`);
      }
      return;
    }

    if (interaction.commandName === 'qua') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await fulfillUserRewards(guildId, interaction.user.id, interaction.channelId);
      const latest = getGuild(guildId);
      const userRewards = latest.rewards?.[interaction.user.id] ?? {};
      const level = levelFromXp(latest.users[interaction.user.id]?.xp ?? 0);
      const lines = LEVEL_REWARDS.map((tier) => formatRewardLine(tier, userRewards[String(tier.level)]));
      const keysToShow = Object.values(userRewards).filter(
        (r) => r.licenseKey && (r.status === 'pending' || r.status === 'dm_key'),
      );
      if (keysToShow.length > 0) {
        lines.push('', '**Key 1 lần của riêng bạn (đừng chia sẻ):**');
        for (const r of keysToShow) {
          lines.push(`Lv.${r.level} (${r.label}):\n\`\`\`text\n${r.licenseKey}\n\`\`\``);
        }
      }
      const embed = new EmbedBuilder()
        .setColor(0xfbbf24)
        .setTitle(`🎁 Quà cấp độ — Lv.${level}`)
        .setDescription(lines.join('\n'));
      await interaction.editReply({ embeds: [embed] });
      return;
    }

    if (interaction.commandName === 'slowmode') {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels)) {
        await interaction.reply({ content: '⚠️ Cần quyền **Manage Channels**.', flags: MessageFlags.Ephemeral });
        return;
      }
      const seconds = interaction.options.getInteger('giay') ?? CHAT_SLOWMODE_SECONDS;
      const applyAll = interaction.options.getBoolean('tat_ca') ?? false;
      const selectedChannel = interaction.options.getChannel('kenh') as TextChannel | null;
      const targets: TextChannel[] = [];

      if (applyAll) {
        for (const ch of interaction.guild.channels.cache.values()) {
          if (ch.type === ChannelType.GuildText) {
            targets.push(ch);
          }
        }
      } else {
        const target = selectedChannel ?? (interaction.channel?.type === ChannelType.GuildText ? interaction.channel : null);
        if (target) {
          targets.push(target);
        }
      }

      if (targets.length === 0) {
        await interaction.reply({ content: '⚠️ Không tìm thấy kênh chữ hợp lệ.', flags: MessageFlags.Ephemeral });
        return;
      }

      let okCount = 0;
      let failCount = 0;
      for (const ch of targets) {
        try {
          await ch.setRateLimitPerUser(seconds, 'Violet anti-spam slowmode');
          okCount += 1;
        } catch {
          failCount += 1;
        }
      }
      const summary =
        seconds === 0
          ? `✅ Đã **tắt slowmode** cho **${okCount}** kênh.`
          : `✅ Đã bật **slowmode ${seconds}s/tin** cho **${okCount}** kênh.`;
      const failNote =
        failCount > 0 ? `\n⚠️ ${failCount} kênh lỗi (kiểm tra quyền **Manage Channels** của Violet).` : '';
      await interaction.reply({ content: `${summary}${failNote}`, flags: MessageFlags.Ephemeral });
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
        await interaction.reply(
          `✅ Đã cài Starboard tại <#${ch.id}> (ngưỡng **${threshold}** ⭐/🔥, tác giả nhận **+${HIGHLIGHT_XP_AMOUNT} XP**/highlight).`,
        );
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

  const wireClientEvents = (targetClient: Client, withMembers: boolean) => {
    targetClient.once(Events.ClientReady, async (readyClient) => {
      console.log(`[violet] Online as ${readyClient.user.tag}${withMembers ? '' : ' (invite tracking off: enable Server Members Intent)'}`);
      void syncBotAvatarOnce(readyClient, 'violet', opts.avatarPath, opts.avatarStatePath);
      if (withMembers) {
        for (const guild of readyClient.guilds.cache.values()) {
          await cacheGuildInvites(guild);
        }
      }
      if (idqhClient) {
        void pollIdqhXpEvents();
      }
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

    targetClient.on(Events.MessageCreate, (message) => {
      void handleMessage(message).catch((error) => {
        console.error('[violet] Message error:', error);
      });
    });

    targetClient.on(Events.MessageReactionAdd, async (reaction) => {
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
        if (!sb.channelId || sb.posted[msg.id]) {
          return;
        }
        const reactors = await reaction.users.fetch();
        const effectiveCount = reactors.filter((u) => !u.bot && u.id !== msg.author?.id).size;
        if (effectiveCount < sb.threshold) {
          return;
        }
        const targetCh = targetClient.channels.cache.get(sb.channelId);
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
          .setFooter({ text: `${emojiName} ${effectiveCount}` })
          .setTimestamp(msg.createdAt);
        const firstImage = msg.attachments.find((a) => a.contentType?.startsWith('image/'));
        if (firstImage) {
          embed.setImage(firstImage.url);
        }
        const posted = await targetCh.send({ embeds: [embed] });
        let updated: VioletGuildData = {
          ...gData,
          starboard: { ...sb, posted: { ...sb.posted, [msg.id]: posted.id } },
        };
        if (msg.author && !msg.author.bot) {
          const hl = awardHighlightXp(updated, msg.author.id, Date.now());
          updated = hl.next;
          saveGuild(guildId, updated);
          if (hl.awarded) {
            const lvNote = hl.levelUp ? ` → lên **Lv.${hl.levelUp}**!` : '';
            await targetCh
              .send(`⭐ Highlight của <@${msg.author.id}> được ghim! Nhận **+${hl.xpAdded} XP**${lvNote}`)
              .catch(() => {});
            if (hl.newMilestones.length > 0) {
              await fulfillUserRewards(guildId, msg.author.id, targetCh.id);
            }
          }
        } else {
          saveGuild(guildId, updated);
        }
      } catch (error) {
        console.warn('[violet] Starboard error:', error instanceof Error ? error.message : error);
      }
    });

    if (withMembers) {
      targetClient.on(Events.InviteCreate, (invite) => {
        if (!invite.guild) return;
        const map = inviteCache.get(invite.guild.id) ?? new Map();
        map.set(invite.code, { uses: invite.uses ?? 0, inviterId: invite.inviterId ?? undefined });
        inviteCache.set(invite.guild.id, map);
      });

      targetClient.on(Events.InviteDelete, (invite) => {
        if (!invite.guild) return;
        inviteCache.get(invite.guild.id)?.delete(invite.code);
      });

      targetClient.on(Events.GuildMemberAdd, async (member) => {
        if (member.user.bot) return;
        try {
          const prev = inviteCache.get(member.guild.id) ?? new Map();
          const current = await member.guild.invites.fetch();
          const nextMap = new Map<string, { readonly uses: number; readonly inviterId?: string }>();
          let matchedInviterId: string | undefined;

          for (const inv of current.values()) {
            const uses = inv.uses ?? 0;
            const prevEntry = prev.get(inv.code);
            nextMap.set(inv.code, { uses, inviterId: inv.inviterId ?? undefined });
            if (!matchedInviterId && prevEntry && uses > prevEntry.uses && inv.inviterId) {
              matchedInviterId = inv.inviterId;
            }
          }
          inviteCache.set(member.guild.id, nextMap);

          if (!matchedInviterId) return;
          const res = recordInviteJoin(
            getGuild(member.guild.id),
            member.id,
            matchedInviterId,
            member.user.createdTimestamp,
            Date.now(),
          );
          if (res.awarded) {
            saveGuild(member.guild.id, res.next);
            const lvNote = res.levelUp ? ` → lên **Lv.${res.levelUp}**!` : '';
            await announceText(
              member.guild.id,
              `👥 <@${matchedInviterId}> vừa mời <@${member.id}> vào server! Nhận **+${res.xpAdded} XP**${lvNote}`,
            );
            if (res.newMilestones.length > 0) {
              await fulfillUserRewards(member.guild.id, matchedInviterId);
            }
          }
        } catch (error) {
          console.warn('[violet] Invite join error:', error instanceof Error ? error.message : error);
        }
      });

      targetClient.on(Events.GuildMemberRemove, (member) => {
        if (member.user?.bot) return;
        const res = recordInviteLeave(getGuild(member.guild.id), member.id, Date.now());
        if (res.clawedBack) {
          saveGuild(member.guild.id, res.next);
          console.log(`[violet] Clawed back ${res.xpRemoved} XP from ${res.inviterId} (early leave).`);
        }
      });
    }

    targetClient.on(Events.InteractionCreate, (interaction) => {
      if (interaction.isChatInputCommand()) {
        void handleSlash(interaction).catch((error) => {
          console.error('[violet] Slash error:', error);
        });
      }
    });
  };

  try {
    client = createVioletClient(true);
    wireClientEvents(client, true);
    await client.login(opts.token);
  } catch (error) {
    if (!isDisallowedIntentError(error)) {
      throw error;
    }
    console.warn(
      '[violet] Server Members Intent is disabled in Discord Developer Portal — falling back without invite tracking until enabled.',
    );
    client.destroy();
    client = createVioletClient(false);
    wireClientEvents(client, false);
    await client.login(opts.token);
  }

  return {
    name: 'violet',
    stop: () => {
      clearInterval(voiceXpTimer);
      if (xpPollTimer) {
        clearInterval(xpPollTimer);
      }
      client.destroy();
    },
  };
}
