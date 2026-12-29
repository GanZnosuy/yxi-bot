import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type VoiceState,
} from 'discord.js';
import { registerBotGlobalCommands, syncBotAvatarOnce } from './avatarSync.js';
import { readJsonFile, writeJsonFileAtomic } from './jsonStore.js';

export interface GameRoleItem {
  readonly key: string;
  readonly label: string;
  readonly emoji: string;
  readonly roleName: string;
  readonly color: number;
}

export const GAME_ROLE_CATALOG: readonly GameRoleItem[] = [
  { key: 'lol', label: 'LoL', emoji: '⚔️', roleName: 'LoL', color: 0x0ea5e9 },
  { key: 'valorant', label: 'Valorant', emoji: '🎯', roleName: 'Valorant', color: 0xf43f5e },
  { key: 'cs2', label: 'CS2', emoji: '💣', roleName: 'CS2', color: 0xf59e0b },
  { key: 'roblox', label: 'Roblox', emoji: '🧱', roleName: 'Roblox', color: 0xef4444 },
  { key: 'minecraft', label: 'Minecraft', emoji: '⛏️', roleName: 'Minecraft', color: 0x22c55e },
  { key: 'genshin', label: 'Genshin', emoji: '✨', roleName: 'Genshin', color: 0x8b5cf6 },
];

export type RsvpChoice = 'yes' | 'maybe' | 'no';

export interface ScheduleEvent {
  readonly id: string;
  readonly guildId: string;
  readonly channelId: string;
  readonly messageId?: string;
  readonly title: string;
  readonly timeLabel: string;
  readonly startAtMs: number;
  readonly creatorId: string;
  readonly yes: readonly string[];
  readonly maybe: readonly string[];
  readonly no: readonly string[];
}

interface MahiruGuildData {
  readonly hubChannelId?: string;
  readonly tempChannels: Readonly<Record<string, string>>;
  readonly events: Readonly<Record<string, ScheduleEvent>>;
}

type MahiruDb = Readonly<Record<string, MahiruGuildData>>;

const EMPTY_GUILD: MahiruGuildData = {
  hubChannelId: undefined,
  tempChannels: {},
  events: {},
};

export function toggleRsvpState(
  event: ScheduleEvent,
  userId: string,
  choice: RsvpChoice,
): ScheduleEvent {
  const already = event[choice].includes(userId);
  const without = (list: readonly string[]) => list.filter((id) => id !== userId);
  return {
    ...event,
    yes: choice === 'yes' && !already ? [...without(event.yes), userId] : without(event.yes),
    maybe:
      choice === 'maybe' && !already ? [...without(event.maybe), userId] : without(event.maybe),
    no: choice === 'no' && !already ? [...without(event.no), userId] : without(event.no),
  };
}

function formatMentions(ids: readonly string[]): string {
  return ids.length > 0 ? ids.map((id) => `<@${id}>`).join(', ') : '_Chưa có_';
}

export function buildScheduleEmbed(event: ScheduleEvent): EmbedBuilder {
  const tsSec = Math.floor(event.startAtMs / 1000);
  return new EmbedBuilder()
    .setColor(0xfbbf24)
    .setTitle(`📅 ${event.title}`)
    .setDescription(`Bắt đầu: **${event.timeLabel}** (<t:${tsSec}:R>)`)
    .addFields(
      { name: `✅ Tham gia (${event.yes.length})`, value: formatMentions(event.yes), inline: true },
      { name: `⏳ Có thể (${event.maybe.length})`, value: formatMentions(event.maybe), inline: true },
      { name: `❌ Bận (${event.no.length})`, value: formatMentions(event.no), inline: true },
    )
    .setFooter({ text: `Tạo bởi Mahiru • ID ${event.id}` });
}

export function parseRelativeMinutes(input: string, nowMs = Date.now()): number | null {
  const trimmed = input.trim();
  const rel = trimmed.match(/^(\d+)\s*(m|p|ph|h|g)?$/i);
  if (rel) {
    const val = Number(rel[1]);
    const unit = (rel[2] || 'm').toLowerCase();
    const minutes = unit === 'h' || unit === 'g' ? val * 60 : val;
    if (minutes >= 1 && minutes <= 7 * 24 * 60) {
      return nowMs + minutes * 60_000;
    }
    return null;
  }
  const hm = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  if (hm) {
    const hour = Number(hm[1]);
    const minute = Number(hm[2]);
    if (hour > 23 || minute > 59) {
      return null;
    }
    const target = new Date(nowMs);
    target.setHours(hour, minute, 0, 0);
    if (target.getTime() <= nowMs) {
      target.setDate(target.getDate() + 1);
    }
    return target.getTime();
  }
  return null;
}

export const mahiruCommandDefinitions = [
  new SlashCommandBuilder()
    .setName('phong')
    .setDescription('Quản lý phòng thoại tự tạo (Temp Voice)')
    .addSubcommand((sub) =>
      sub
        .setName('setup')
        .setDescription('Đặt kênh "Tạo phòng" (Admin/Manage Channels)')
        .addChannelOption((opt) =>
          opt
            .setName('kenh')
            .setDescription('Kênh thoại làm điểm bấm tạo phòng')
            .addChannelTypes(ChannelType.GuildVoice)
            .setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('ten')
        .setDescription('Đổi tên phòng thoại tạm của bạn')
        .addStringOption((opt) =>
          opt.setName('ten_moi').setDescription('Tên phòng mới').setRequired(true).setMaxLength(60),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('khoa')
        .setDescription('Khóa hoặc mở khóa phòng thoại tạm của bạn')
        .addBooleanOption((opt) =>
          opt.setName('trang_thai').setDescription('true = khóa, false = mở').setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('gioihan')
        .setDescription('Đặt số người tối đa trong phòng thoại tạm')
        .addIntegerOption((opt) =>
          opt
            .setName('so_nguoi')
            .setDescription('0 = không giới hạn, tối đa 99')
            .setRequired(true)
            .setMinValue(0)
            .setMaxValue(99),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('duoi')
        .setDescription('Đẩy 1 thành viên ra khỏi phòng thoại tạm của bạn')
        .addUserOption((opt) =>
          opt.setName('nguoi').setDescription('Người cần mời ra').setRequired(true),
        ),
    ),
  new SlashCommandBuilder()
    .setName('lich')
    .setDescription('Hẹn giờ chơi game kèm nút RSVP và nhắc tự động')
    .addSubcommand((sub) =>
      sub
        .setName('tao')
        .setDescription('Tạo lịch hẹn mới trong kênh hiện tại')
        .addStringOption((opt) =>
          opt.setName('noi_dung').setDescription('Tên kèo (vd: Leo rank Valorant)').setRequired(true).setMaxLength(100),
        )
        .addStringOption((opt) =>
          opt.setName('thoi_gian').setDescription('Vd: 20:30 hoặc 30m hoặc 2h').setRequired(true).setMaxLength(20),
        ),
    ),
  new SlashCommandBuilder()
    .setName('game')
    .setDescription('Bảng chọn role game bằng nút bấm')
    .addSubcommand((sub) =>
      sub.setName('bang').setDescription('Đăng bảng chọn role game trong kênh này'),
    ),
].map((b) => b.toJSON());

function buildRsvpRow(eventId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`mahiru:rsvp:${eventId}:yes`)
      .setLabel('Tham gia')
      .setEmoji('✅')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`mahiru:rsvp:${eventId}:maybe`)
      .setLabel('Có thể')
      .setEmoji('⏳')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`mahiru:rsvp:${eventId}:no`)
      .setLabel('Bận')
      .setEmoji('❌')
      .setStyle(ButtonStyle.Danger),
  );
}

function buildGameRoleRows(): ActionRowBuilder<ButtonBuilder>[] {
  const row1 = new ActionRowBuilder<ButtonBuilder>();
  const row2 = new ActionRowBuilder<ButtonBuilder>();
  GAME_ROLE_CATALOG.forEach((item, idx) => {
    const btn = new ButtonBuilder()
      .setCustomId(`mahiru:role:${item.key}`)
      .setLabel(item.label)
      .setEmoji(item.emoji)
      .setStyle(ButtonStyle.Secondary);
    if (idx < 3) {
      row1.addComponents(btn);
    } else {
      row2.addComponents(btn);
    }
  });
  return [row1, row2];
}

export interface MahiruBotOptions {
  readonly token: string;
  readonly dataFile: string;
  readonly avatarPath: string;
  readonly avatarStatePath: string;
  readonly guildId?: string;
}

export interface ManagedBotHandle {
  readonly name: string;
  stop(): void;
}

export async function startMahiruBot(opts: MahiruBotOptions): Promise<ManagedBotHandle> {
  let db: MahiruDb = readJsonFile<MahiruDb>(opts.dataFile, {});
  const timers: NodeJS.Timeout[] = [];

  const getGuild = (guildId: string): MahiruGuildData => db[guildId] ?? EMPTY_GUILD;
  const saveGuild = (guildId: string, next: MahiruGuildData) => {
    db = { ...db, [guildId]: next };
    writeJsonFileAtomic(opts.dataFile, db);
  };

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  });

  const scheduleReminders = (event: ScheduleEvent) => {
    const now = Date.now();
    const reminders = [
      { delayMs: event.startAtMs - 15 * 60_000 - now, label: 'còn **15 phút** nữa bắt đầu' },
      { delayMs: event.startAtMs - now, label: '**bắt đầu ngay bây giờ**' },
    ];
    for (const r of reminders) {
      if (r.delayMs <= 1_000) {
        continue;
      }
      const timer = setTimeout(() => {
        const latest = getGuild(event.guildId).events[event.id];
        if (!latest || latest.yes.length === 0) {
          return;
        }
        const ch = client.channels.cache.get(latest.channelId);
        if (ch && ch.isSendable()) {
          const pings = latest.yes.map((id) => `<@${id}>`).join(' ');
          void ch.send(`⏰ ${pings} — Kèo **${latest.title}** ${r.label}!`).catch(() => {});
        }
      }, r.delayMs);
      timer.unref();
      timers.push(timer);
    }
  };

  const handleVoiceUpdate = async (oldState: VoiceState, newState: VoiceState) => {
    if (oldState.channelId === newState.channelId) {
      return;
    }
    const guildId = newState.guild.id;
    const gData = getGuild(guildId);

    // Create temp room when joining hub channel.
    if (newState.channel && gData.hubChannelId && newState.channelId === gData.hubChannelId) {
      const member = newState.member;
      if (member && !member.user.bot) {
        try {
          const created = await newState.guild.channels.create({
            name: `🎧 Phòng của ${member.displayName}`.slice(0, 90),
            type: ChannelType.GuildVoice,
            parent: newState.channel.parentId ?? undefined,
          });
          await member.voice.setChannel(created);
          saveGuild(guildId, {
            ...gData,
            tempChannels: { ...gData.tempChannels, [created.id]: member.id },
          });
        } catch (error) {
          console.warn('[mahiru] Temp voice create failed:', error instanceof Error ? error.message : error);
        }
      }
    }

    // Delete empty tracked temp room when someone leaves.
    if (oldState.channel && gData.tempChannels[oldState.channel.id]) {
      const humans = oldState.channel.members.filter((m) => !m.user.bot).size;
      if (humans === 0) {
        const nextTemp = { ...getGuild(guildId).tempChannels };
        delete nextTemp[oldState.channel.id];
        saveGuild(guildId, { ...getGuild(guildId), tempChannels: nextTemp });
        await oldState.channel.delete().catch(() => {});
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

    if (interaction.commandName === 'phong') {
      const sub = interaction.options.getSubcommand();
      if (sub === 'setup') {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels)) {
          await interaction.reply({ content: '⚠️ Cần quyền **Manage Channels**.', flags: MessageFlags.Ephemeral });
          return;
        }
        const ch = interaction.options.getChannel('kenh', true);
        saveGuild(guildId, { ...gData, hubChannelId: ch.id });
        await interaction.reply(`✅ Đã đặt <#${ch.id}> làm kênh **Tạo phòng thoại**.`);
        return;
      }

      const member = await interaction.guild.members.fetch(interaction.user.id);
      const voiceCh = member.voice.channel;
      if (!voiceCh || gData.tempChannels[voiceCh.id] !== interaction.user.id) {
        await interaction.reply({
          content: '⚠️ Bạn phải đang ở trong **phòng thoại tạm của chính mình**.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (sub === 'ten') {
        const name = interaction.options.getString('ten_moi', true).trim();
        await voiceCh.setName(name);
        await interaction.reply({ content: `✅ Đã đổi tên phòng thành **${name}**.`, flags: MessageFlags.Ephemeral });
        return;
      }
      if (sub === 'khoa') {
        const lock = interaction.options.getBoolean('trang_thai', true);
        await voiceCh.permissionOverwrites.edit(interaction.guild.roles.everyone, {
          Connect: lock ? false : null,
        });
        await interaction.reply({
          content: lock ? '🔒 Đã **khóa** phòng thoại.' : '🔓 Đã **mở khóa** phòng thoại.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (sub === 'gioihan') {
        const limit = interaction.options.getInteger('so_nguoi', true);
        if (voiceCh.type === ChannelType.GuildVoice) {
          await voiceCh.setUserLimit(limit);
        }
        await interaction.reply({
          content: limit === 0 ? '✅ Đã bỏ giới hạn số người.' : `✅ Giới hạn tối đa: **${limit} người**.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (sub === 'duoi') {
        const target = interaction.options.getUser('nguoi', true);
        const targetMember = voiceCh.members.get(target.id);
        if (!targetMember) {
          await interaction.reply({ content: 'Người đó không ở trong phòng của bạn.', flags: MessageFlags.Ephemeral });
          return;
        }
        await targetMember.voice.disconnect();
        await interaction.reply({ content: `👢 Đã mời <@${target.id}> ra khỏi phòng.`, flags: MessageFlags.Ephemeral });
      }
      return;
    }

    if (interaction.commandName === 'lich') {
      const title = interaction.options.getString('noi_dung', true).trim();
      const timeLabel = interaction.options.getString('thoi_gian', true).trim();
      const startAtMs = parseRelativeMinutes(timeLabel);
      if (!startAtMs) {
        await interaction.reply({
          content: '⚠️ Giờ không hợp lệ. Dùng kiểu `20:30`, `30m` hoặc `2h`.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const id = Date.now().toString(36).slice(-5);
      const event: ScheduleEvent = {
        id,
        guildId,
        channelId: interaction.channelId,
        title,
        timeLabel,
        startAtMs,
        creatorId: interaction.user.id,
        yes: [interaction.user.id],
        maybe: [],
        no: [],
      };
      const msg = await interaction.reply({
        embeds: [buildScheduleEmbed(event)],
        components: [buildRsvpRow(id)],
        fetchReply: true,
      });
      saveGuild(guildId, {
        ...gData,
        events: { ...gData.events, [id]: { ...event, messageId: msg.id } },
      });
      scheduleReminders(event);
      return;
    }

    if (interaction.commandName === 'game') {
      const embed = new EmbedBuilder()
        .setColor(0xec4899)
        .setTitle('🎮 Chọn Game bạn hay chơi')
        .setDescription('Bấm nút bên dưới để tự nhận/bỏ role và dễ tìm team trong server.');
      await interaction.reply({ embeds: [embed], components: buildGameRoleRows() });
    }
  };

  const handleButton = async (interaction: ButtonInteraction) => {
    if (!interaction.guildId || !interaction.guild) {
      return;
    }
    const parts = interaction.customId.split(':');
    if (parts[0] !== 'mahiru') {
      return;
    }
    if (parts[1] === 'rsvp') {
      const [, , eventId, choice] = parts;
      if (choice !== 'yes' && choice !== 'maybe' && choice !== 'no') {
        return;
      }
      const gData = getGuild(interaction.guildId);
      const event = gData.events[eventId];
      if (!event) {
        await interaction.reply({ content: 'Lịch hẹn này đã hết hạn.', flags: MessageFlags.Ephemeral });
        return;
      }
      const next = toggleRsvpState(event, interaction.user.id, choice);
      saveGuild(interaction.guildId, {
        ...gData,
        events: { ...gData.events, [eventId]: next },
      });
      await interaction.update({ embeds: [buildScheduleEmbed(next)], components: [buildRsvpRow(eventId)] });
      return;
    }
    if (parts[1] === 'role') {
      const item = GAME_ROLE_CATALOG.find((r) => r.key === parts[2]);
      if (!item) {
        return;
      }
      try {
        let role = interaction.guild.roles.cache.find((r) => r.name === item.roleName);
        if (!role) {
          role = await interaction.guild.roles.create({
            name: item.roleName,
            color: item.color,
            mentionable: true,
          });
        }
        const member = await interaction.guild.members.fetch(interaction.user.id);
        if (member.roles.cache.has(role.id)) {
          await member.roles.remove(role);
          await interaction.reply({ content: `❎ Đã bỏ role **${role.name}**.`, flags: MessageFlags.Ephemeral });
        } else {
          await member.roles.add(role);
          await interaction.reply({ content: `✅ Đã nhận role **${role.name}**.`, flags: MessageFlags.Ephemeral });
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        await interaction.reply({
          content: `⚠️ Mahiru thiếu quyền **Manage Roles** (hoặc role thấp hơn role game): ${msg}`,
          flags: MessageFlags.Ephemeral,
        });
      }
    }
  };

  client.once(Events.ClientReady, async (readyClient) => {
    console.log(`[mahiru] Online as ${readyClient.user.tag}`);
    void syncBotAvatarOnce(readyClient, 'mahiru', opts.avatarPath, opts.avatarStatePath);
    try {
      await registerBotGlobalCommands(
        opts.token,
        readyClient.user.id,
        mahiruCommandDefinitions,
        opts.guildId,
      );
      console.log(`[mahiru] Registered ${mahiruCommandDefinitions.length} global slash commands.`);
    } catch (error) {
      console.warn('[mahiru] Command register failed:', error instanceof Error ? error.message : error);
    }
  });

  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    void handleVoiceUpdate(oldState, newState);
  });

  client.on(Events.InteractionCreate, (interaction) => {
    if (interaction.isChatInputCommand()) {
      void handleSlash(interaction).catch((error) => {
        console.error('[mahiru] Slash error:', error);
      });
    } else if (interaction.isButton()) {
      void handleButton(interaction).catch((error) => {
        console.error('[mahiru] Button error:', error);
      });
    }
  });

  await client.login(opts.token);
  return {
    name: 'mahiru',
    stop: () => {
      for (const t of timers) {
        clearTimeout(t);
      }
      client.destroy();
    },
  };
}
