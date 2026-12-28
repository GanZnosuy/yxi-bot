import {
  MessageFlags,
  REST,
  Routes,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Interaction,
} from 'discord.js';
import { aiCommandBuilders, handleAiCommand, type AiCommandOptions } from './aiCommands.js';
import type { VoiceAnnouncerManager } from './announcer.js';
import type { BotConfig } from './config.js';
import type { MuseConfig } from './museClient.js';
import { formatAnnouncementText, sanitizeSpokenName } from './nameFormat.js';
import type { SettingsStore } from './store.js';
import { VOICE_PRESETS } from './tts.js';
import type { VoiceStyle } from './types.js';

export const commandDefinitions = [
  new SlashCommandBuilder()
    .setName('thongbao')
    .setDescription('Cài đặt thông báo đọc tên khi có người vào kênh thoại')
    .addSubcommand((sub) =>
      sub.setName('bat').setDescription('Bật thông báo giọng nói khi vào kênh thoại'),
    )
    .addSubcommand((sub) =>
      sub.setName('tat').setDescription('Tắt thông báo giọng nói'),
    )
    .addSubcommand((sub) =>
      sub
        .setName('roi_kenh')
        .setDescription('Bật hoặc tắt đọc tên khi có người rời kênh thoại')
        .addBooleanOption((opt) =>
          opt.setName('bat_tat').setDescription('true = bật, false = tắt').setRequired(true),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('mau')
        .setDescription('Đổi câu chào khi vào kênh thoại (dùng {name} làm tên người)')
        .addStringOption((opt) =>
          opt
            .setName('noi_dung')
            .setDescription('Ví dụ: {name} đã vào kênh thoại')
            .setRequired(true)
            .setMaxLength(120),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('mau_roi')
        .setDescription('Đổi câu tạm biệt khi rời kênh thoại (dùng {name} làm tên người)')
        .addStringOption((opt) =>
          opt
            .setName('noi_dung')
            .setDescription('Ví dụ: またね、{name} さま')
            .setRequired(true)
            .setMaxLength(120),
        ),
    )
    .addSubcommand((sub) =>
      sub
        .setName('giong')
        .setDescription('Đổi kiểu giọng đọc anime / dễ thương cho bot')
        .addStringOption((opt) =>
          opt
            .setName('kieu')
            .setDescription('Chọn kiểu giọng đọc')
            .setRequired(true)
            .addChoices(
              { name: '🌸 Tawa thật + đọc {name}-sama (Mặc định)', value: 'tawa' },
              { name: '🎀 Chỉ giọng Tawa thật (tức thì, không TTS)', value: 'tawa_clip' },
              { name: '🇯🇵 Anime Nhật Bản', value: 'nhat_anime' },
              { name: '🌸 Anime tiếng Việt', value: 'anime' },
              { name: '✨ Waifu / Chị gái nhẹ nhàng', value: 'waifu' },
              { name: '🎀 Chibi / Loli siêu cute', value: 'chibi' },
              { name: '🔊 Giọng gốc bình thường', value: 'goc' },
            ),
        ),
    )
    .addSubcommand((sub) =>
      sub.setName('trang_thai').setDescription('Xem cấu hình thông báo hiện tại của server'),
    ),
  new SlashCommandBuilder()
    .setName('ten')
    .setDescription('Đặt cách bot đọc tên của bạn (bỏ trống để về mặc định)')
    .addStringOption((opt) =>
      opt
        .setName('ten_doc')
        .setDescription('Tên bạn muốn bot đọc khi vào kênh')
        .setRequired(false)
        .setMaxLength(40),
    ),
  new SlashCommandBuilder()
    .setName('testdoc')
    .setDescription('Thử cho bot vào kênh thoại và đọc 1 câu ngay')
    .addStringOption((opt) =>
      opt
        .setName('noi_dung')
        .setDescription('Câu muốn bot đọc thử (bỏ trống sẽ đọc tên của bạn)')
        .setRequired(false)
        .setMaxLength(120),
    )
    .addStringOption((opt) =>
      opt
        .setName('loai')
        .setDescription('Chọn nghe thử bản vào phòng hay rời phòng')
        .setRequired(false)
        .addChoices(
          { name: '🟢 Vào phòng (Join)', value: 'vao' },
          { name: '🔴 Rời phòng (Leave)', value: 'roi' },
        ),
    ),
  new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Cho bot rời kênh thoại ngay'),
  ...aiCommandBuilders,
].map((builder) => builder.toJSON());

export async function registerCommands(config: BotConfig): Promise<void> {
  const rest = new REST({ version: '10' }).setToken(config.discordToken);

  // Register Global commands only and clear guild duplicates to prevent x2 commands.
  await rest.put(Routes.applicationCommands(config.discordClientId), {
    body: commandDefinitions,
  });
  if (config.discordGuildId) {
    await rest.put(
      Routes.applicationGuildCommands(config.discordClientId, config.discordGuildId),
      { body: [] },
    );
  }
  console.log(`Registered ${commandDefinitions.length} global slash commands (deduped).`);
}

export function createInteractionHandler(
  store: SettingsStore,
  manager: VoiceAnnouncerManager,
  museConfig?: MuseConfig,
  discordClientId?: string,
  aiOptions?: AiCommandOptions,
) {
  return async function onInteraction(interaction: Interaction): Promise<void> {
    if (!interaction.isChatInputCommand()) {
      return;
    }
    await handleSlashCommand(interaction, store, manager, museConfig, discordClientId, aiOptions);
  };
}

async function handleSlashCommand(
  interaction: ChatInputCommandInteraction,
  store: SettingsStore,
  manager: VoiceAnnouncerManager,
  museConfig?: MuseConfig,
  discordClientId?: string,
  aiOptions?: AiCommandOptions,
): Promise<void> {
  if (!interaction.guildId) {
    await interaction.reply({
      content: 'Lệnh này chỉ dùng được trong server Discord.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const guildId = interaction.guildId;

  if (interaction.commandName === 'thongbao') {
    const sub = interaction.options.getSubcommand();
    if (sub === 'bat') {
      store.updateGuild(guildId, { enabled: true });
      await interaction.reply('✅ Đã **bật** thông báo đọc tên khi có người vào kênh thoại.');
      return;
    }
    if (sub === 'tat') {
      store.updateGuild(guildId, { enabled: false });
      manager.getOrCreate(guildId).leave();
      await interaction.reply('🔕 Đã **tắt** thông báo giọng nói.');
      return;
    }
    if (sub === 'roi_kenh') {
      const enabled = interaction.options.getBoolean('bat_tat', true);
      store.updateGuild(guildId, { announceLeave: enabled });
      await interaction.reply(
        enabled
          ? '✅ Đã **bật** đọc tên khi có người rời kênh thoại.'
          : '🔕 Đã **tắt** đọc tên khi có người rời kênh thoại.',
      );
      return;
    }
    if (sub === 'mau') {
      const template = interaction.options.getString('noi_dung', true).trim();
      if (!template.toLowerCase().includes('{name}')) {
        await interaction.reply({
          content: '⚠️ Câu mẫu phải chứa `{name}` để chèn tên người vào (vd: `{name} đã vào kênh`).',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      store.updateGuild(guildId, { joinTemplate: template });
      await interaction.reply(`✅ Đã đổi câu chào thành: \`${template}\``);
      return;
    }
    if (sub === 'mau_roi') {
      const template = interaction.options.getString('noi_dung', true).trim();
      if (!template.toLowerCase().includes('{name}')) {
        await interaction.reply({
          content: '⚠️ Câu mẫu phải chứa `{name}` để chèn tên người rời phòng (vd: `またね、{name} さま`).',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      store.updateGuild(guildId, { leaveTemplate: template });
      await interaction.reply(`✅ Đã đổi câu tạm biệt thành: \`${template}\``);
      return;
    }
    if (sub === 'giong') {
      const style = interaction.options.getString('kieu', true) as VoiceStyle;
      store.updateGuild(guildId, { voiceStyle: style });
      if (style === 'tawa' || style === 'tawa_clip') {
        void manager.getOrCreate(guildId).prewarmTawaClips();
      }
      await interaction.reply(
        `✅ Đã đổi giọng đọc sang: **${VOICE_PRESETS[style].label}**\nGõ \`/testdoc\` trong kênh thoại để nghe thử ngay!`,
      );
      return;
    }
    const cfg = store.getGuild(guildId);
    const voiceLabel = VOICE_PRESETS[cfg.voiceStyle]?.label ?? VOICE_PRESETS.tawa.label;
    await interaction.reply({
      content: [
        '**Trạng thái Bot đọc tên kênh thoại:**',
        `• Hoạt động: **${cfg.enabled ? 'BẬT' : 'TẮT'}**`,
        `• Giọng đọc: **${voiceLabel}**`,
        `• Chỉ đọc khi có người sẵn trong kênh: **${cfg.onlyWhenOthersPresent ? 'CÓ' : 'KHÔNG'}**`,
        `• Đọc khi rời kênh: **${cfg.announceLeave ? 'BẬT' : 'TẮT'}**`,
        `• Câu chào: \`${cfg.joinTemplate}\``,
        `• Câu tạm biệt: \`${cfg.leaveTemplate}\``,
        `• Số tên tùy chỉnh: **${Object.keys(cfg.customNames).length}**`,
      ].join('\n'),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (interaction.commandName === 'ten') {
    const rawName = interaction.options.getString('ten_doc');
    if (!rawName || rawName.trim().length === 0) {
      store.setCustomName(guildId, interaction.user.id, null);
      await interaction.reply({
        content: '✅ Đã reset tên đọc về mặc định theo tên hiển thị của bạn.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const clean = sanitizeSpokenName(rawName, interaction.user.username);
    store.setCustomName(guildId, interaction.user.id, clean);
    void manager.getOrCreate(guildId).prewarmMemberName(clean);
    await interaction.reply({
      content: `✅ Từ giờ khi bạn vào kênh thoại, bot sẽ đọc: **${clean}**`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (interaction.commandName === 'testdoc') {
    const member = interaction.member as GuildMember | null;
    const voiceChannel = member?.voice?.channel;
    if (!voiceChannel) {
      await interaction.reply({
        content: 'Bạn cần vào phòng thoại (Voice Channel) trước khi bấm `/testdoc`.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const custom = interaction.options.getString('noi_dung')?.trim();
    const loai = interaction.options.getString('loai') === 'roi' ? 'leave' : 'join';
    const cfg = store.getGuild(guildId);
    const spokenName =
      cfg.customNames[interaction.user.id] ??
      sanitizeSpokenName(member.displayName, interaction.user.username);
    const template = loai === 'leave' ? cfg.leaveTemplate : cfg.joinTemplate;
    const text = custom || formatAnnouncementText(template, spokenName);

    manager
      .getOrCreate(guildId)
      .announceCustom(voiceChannel, text, custom ? undefined : spokenName, loai);
    await interaction.reply({
      content:
        loai === 'leave'
          ? `👋 Đang vào kênh **${voiceChannel.name}** đọc mẫu rời phòng: *"${text}"*`
          : `🔊 Đang vào kênh **${voiceChannel.name}** đọc: *"${text}"*`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (interaction.commandName === 'leave') {
    manager.getOrCreate(guildId).leave();
    await interaction.reply({
      content: '👋 Bot đã rời kênh thoại.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await handleAiCommand(interaction, museConfig, discordClientId, aiOptions);
}
