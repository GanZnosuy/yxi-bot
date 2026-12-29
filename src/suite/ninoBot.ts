import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
} from 'discord.js';
import { registerBotGlobalCommands, syncBotAvatarOnce } from './avatarSync.js';
import { readJsonFile, writeJsonFileAtomic } from './jsonStore.js';

export interface DebtEntry {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly item: string;
  readonly settled: boolean;
  readonly createdAt: number;
}

export interface NinoGuildData {
  readonly debts: readonly DebtEntry[];
  readonly bakaWeek: string;
  readonly bakaCounts: Readonly<Record<string, number>>;
}

type NinoDb = Readonly<Record<string, NinoGuildData>>;

export function getIsoWeekKey(date = new Date()): string {
  const copy = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = copy.getUTCDay() || 7;
  copy.setUTCDate(copy.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(copy.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((copy.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${copy.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function splitIntoTeams(
  entries: readonly string[],
  teamCount = 2,
  rng: () => number = Math.random,
): string[][] {
  const clean = entries.map((e) => e.trim()).filter((e) => e.length > 0);
  const count = Math.max(2, Math.min(Math.floor(teamCount), Math.max(2, clean.length)));
  const pool = [...clean];
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const teams: string[][] = Array.from({ length: count }, () => []);
  pool.forEach((member, idx) => {
    teams[idx % count].push(member);
  });
  return teams;
}

export function pickRandomEntry(
  entries: readonly string[],
  rng: () => number = Math.random,
): string | null {
  const clean = entries.map((e) => e.trim()).filter((e) => e.length > 0);
  if (clean.length === 0) {
    return null;
  }
  return clean[Math.floor(rng() * clean.length)];
}

export function emptyNinoGuild(weekKey = getIsoWeekKey()): NinoGuildData {
  return { debts: [], bakaWeek: weekKey, bakaCounts: {} };
}

export function addDebt(
  data: NinoGuildData,
  fromId: string,
  toId: string,
  item: string,
  nowMs = Date.now(),
): { readonly next: NinoGuildData; readonly entry: DebtEntry } {
  const id = nowMs.toString(36).slice(-5);
  const entry: DebtEntry = {
    id,
    fromId,
    toId,
    item: item.trim().slice(0, 120),
    settled: false,
    createdAt: nowMs,
  };
  return { next: { ...data, debts: [...data.debts, entry] }, entry };
}

export function settleDebt(
  data: NinoGuildData,
  id: string,
): { readonly next: NinoGuildData; readonly found: boolean } {
  let found = false;
  const debts = data.debts.map((d) => {
    if (d.id === id && !d.settled) {
      found = true;
      return { ...d, settled: true };
    }
    return d;
  });
  return { next: { ...data, debts }, found };
}

export function removeDebt(
  data: NinoGuildData,
  id: string,
): { readonly next: NinoGuildData; readonly found: boolean } {
  const debts = data.debts.filter((d) => d.id !== id);
  return { next: { ...data, debts }, found: debts.length !== data.debts.length };
}

export function incrementBaka(
  data: NinoGuildData,
  userId: string,
  weekKey = getIsoWeekKey(),
): { readonly next: NinoGuildData; readonly count: number } {
  const baseCounts = data.bakaWeek === weekKey ? data.bakaCounts : {};
  const count = (baseCounts[userId] ?? 0) + 1;
  return {
    next: {
      ...data,
      bakaWeek: weekKey,
      bakaCounts: { ...baseCounts, [userId]: count },
    },
    count,
  };
}

export function getTopBaka(
  data: NinoGuildData,
  weekKey = getIsoWeekKey(),
  limit = 10,
): Array<{ readonly userId: string; readonly count: number }> {
  if (data.bakaWeek !== weekKey) {
    return [];
  }
  return Object.entries(data.bakaCounts)
    .map(([userId, count]) => ({ userId, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

export const ninoCommandDefinitions = [
  new SlashCommandBuilder()
    .setName('chiateam')
    .setDescription('Chia đội ngẫu nhiên từ kênh thoại hoặc danh sách tên')
    .addIntegerOption((opt) =>
      opt.setName('so_doi').setDescription('Số đội (mặc định 2)').setMinValue(2).setMaxValue(5),
    )
    .addStringOption((opt) =>
      opt.setName('danh_sach').setDescription('Tên cách nhau bằng dấu phẩy (bỏ trống = lấy phòng voice)').setMaxLength(300),
    ),
  new SlashCommandBuilder()
    .setName('quay')
    .setDescription('Vòng quay random chọn 1 lựa chọn hoặc 1 người trong phòng thoại')
    .addStringOption((opt) =>
      opt
        .setName('lua_chon')
        .setDescription('Vd: LoL, Valorant, CS2 (hoặc gõ "voice" để bốc người trong phòng)')
        .setRequired(true)
        .setMaxLength(300),
    ),
  new SlashCommandBuilder()
    .setName('keo')
    .setDescription('Sổ kèo / ghi nợ chầu nước với bạn bè')
    .addSubcommand((sub) =>
      sub
        .setName('tao')
        .setDescription('Ghi 1 kèo nợ mới')
        .addUserOption((opt) => opt.setName('nguoi_no').setDescription('Người thua kèo').setRequired(true))
        .addUserOption((opt) => opt.setName('chu_no').setDescription('Người thắng kèo').setRequired(true))
        .addStringOption((opt) => opt.setName('noi_dung').setDescription('Vd: 1 ly trà sữa').setRequired(true).setMaxLength(100)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('xong')
        .setDescription('Đánh dấu kèo đã trả')
        .addStringOption((opt) => opt.setName('ma').setDescription('Mã kèo').setRequired(true)),
    )
    .addSubcommand((sub) =>
      sub
        .setName('xoa')
        .setDescription('Xóa 1 kèo')
        .addStringOption((opt) => opt.setName('ma').setDescription('Mã kèo').setRequired(true)),
    ),
  new SlashCommandBuilder().setName('no').setDescription('Xem danh sách kèo chưa trả trong server'),
  new SlashCommandBuilder()
    .setName('baka')
    .setDescription('Bộ đếm Baka hàng tuần của server')
    .addSubcommand((sub) =>
      sub
        .setName('tag')
        .setDescription('Cộng 1 điểm Baka cho ai đó (cooldown 10s)')
        .addUserOption((opt) => opt.setName('nguoi').setDescription('Nạn nhân').setRequired(true)),
    )
    .addSubcommand((sub) => sub.setName('top').setDescription('Xem bảng xếp hạng Baka tuần này')),
].map((b) => b.toJSON());

function buildTeamsEmbed(teams: readonly (readonly string[])[]): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(0xf43f5e)
    .setTitle('🎲 Kết quả chia team — Nino')
    .addFields(
      teams.map((team, idx) => ({
        name: `Team ${idx + 1} (${team.length})`,
        value: team.length > 0 ? team.map((m) => `• ${m}`).join('\n') : '_Trống_',
        inline: true,
      })),
    );
}

export interface NinoBotOptions {
  readonly token: string;
  readonly dataFile: string;
  readonly avatarPath: string;
  readonly avatarStatePath: string;
  readonly guildId?: string;
}

export async function startNinoBot(opts: NinoBotOptions): Promise<{ name: string; stop(): void }> {
  let db: NinoDb = readJsonFile<NinoDb>(opts.dataFile, {});
  const lastRosters = new Map<string, { readonly members: readonly string[]; readonly teamCount: number }>();
  const bakaCooldown = new Map<string, number>();

  const getGuild = (guildId: string): NinoGuildData => db[guildId] ?? emptyNinoGuild();
  const saveGuild = (guildId: string, next: NinoGuildData) => {
    db = { ...db, [guildId]: next };
    writeJsonFileAtomic(opts.dataFile, db);
  };

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  });

  const handleSlash = async (interaction: ChatInputCommandInteraction) => {
    if (!interaction.guildId || !interaction.guild) {
      await interaction.reply({ content: 'Chỉ dùng trong server Discord.', flags: MessageFlags.Ephemeral });
      return;
    }
    const guildId = interaction.guildId;
    const gData = getGuild(guildId);

    if (interaction.commandName === 'chiateam') {
      const teamCount = interaction.options.getInteger('so_doi') ?? 2;
      const rawList = interaction.options.getString('danh_sach')?.trim();
      let members: string[] = [];
      if (rawList) {
        members = rawList.split(',').map((s) => s.trim()).filter(Boolean);
      } else {
        const gm = interaction.member as GuildMember | null;
        const voiceCh = gm?.voice?.channel;
        if (!voiceCh) {
          await interaction.reply({
            content: '⚠️ Hãy vào phòng thoại hoặc điền `danh_sach` cách nhau bằng dấu phẩy.',
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        members = [...voiceCh.members.filter((m) => !m.user.bot).values()].map((m) => m.displayName);
      }
      if (members.length < 2) {
        await interaction.reply({ content: '⚠️ Cần ít nhất 2 người để chia team.', flags: MessageFlags.Ephemeral });
        return;
      }
      const key = Date.now().toString(36).slice(-5);
      lastRosters.set(key, { members, teamCount });
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`nino:reroll:${key}`)
          .setLabel('Chia lại')
          .setEmoji('🎲')
          .setStyle(ButtonStyle.Primary),
      );
      await interaction.reply({
        embeds: [buildTeamsEmbed(splitIntoTeams(members, teamCount))],
        components: [row],
      });
      return;
    }

    if (interaction.commandName === 'quay') {
      const raw = interaction.options.getString('lua_chon', true).trim();
      let choices: string[] = [];
      if (raw.toLowerCase() === 'voice') {
        const gm = interaction.member as GuildMember | null;
        const voiceCh = gm?.voice?.channel;
        if (!voiceCh) {
          await interaction.reply({ content: '⚠️ Bạn cần ở trong phòng thoại để quay `voice`.', flags: MessageFlags.Ephemeral });
          return;
        }
        choices = [...voiceCh.members.filter((m) => !m.user.bot).values()].map((m) => m.displayName);
      } else {
        choices = raw.split(',').map((s) => s.trim()).filter(Boolean);
      }
      const picked = pickRandomEntry(choices);
      if (!picked) {
        await interaction.reply({ content: '⚠️ Danh sách lựa chọn đang rỗng.', flags: MessageFlags.Ephemeral });
        return;
      }
      await interaction.reply(`🎯 Nino quay trúng: **${picked}**!`);
      return;
    }

    if (interaction.commandName === 'keo') {
      const sub = interaction.options.getSubcommand();
      if (sub === 'tao') {
        const from = interaction.options.getUser('nguoi_no', true);
        const to = interaction.options.getUser('chu_no', true);
        const item = interaction.options.getString('noi_dung', true);
        const { next, entry } = addDebt(gData, from.id, to.id, item);
        saveGuild(guildId, next);
        await interaction.reply(
          `📝 Đã ghi kèo \`${entry.id}\`: <@${from.id}> nợ <@${to.id}> **${entry.item}**.`,
        );
        return;
      }
      const id = interaction.options.getString('ma', true).trim();
      if (sub === 'xong') {
        const { next, found } = settleDebt(gData, id);
        if (!found) {
          await interaction.reply({ content: `Không tìm thấy kèo chưa trả có mã \`${id}\`.`, flags: MessageFlags.Ephemeral });
          return;
        }
        saveGuild(guildId, next);
        await interaction.reply(`✅ Đã chốt xong kèo \`${id}\`!`);
        return;
      }
      const { next, found } = removeDebt(gData, id);
      if (!found) {
        await interaction.reply({ content: `Không tìm thấy kèo \`${id}\`.`, flags: MessageFlags.Ephemeral });
        return;
      }
      saveGuild(guildId, next);
      await interaction.reply(`🗑️ Đã xóa kèo \`${id}\`.`);
      return;
    }

    if (interaction.commandName === 'no') {
      const open = gData.debts.filter((d) => !d.settled);
      if (open.length === 0) {
        await interaction.reply('✨ Cả server sạch nợ, chưa có kèo nào treo!');
        return;
      }
      const lines = open
        .slice(-20)
        .map((d) => `• \`${d.id}\` — <@${d.fromId}> nợ <@${d.toId}>: **${d.item}**`);
      const embed = new EmbedBuilder()
        .setColor(0xf97316)
        .setTitle(`📒 Sổ kèo chưa trả (${open.length})`)
        .setDescription(lines.join('\n'));
      await interaction.reply({ embeds: [embed] });
      return;
    }

    if (interaction.commandName === 'baka') {
      const sub = interaction.options.getSubcommand();
      if (sub === 'tag') {
        const now = Date.now();
        const prev = bakaCooldown.get(interaction.user.id) ?? 0;
        if (now - prev < 10_000) {
          await interaction.reply({
            content: `⏳ Đợi **${Math.ceil((10_000 - (now - prev)) / 1000)}s** rồi tag tiếp.`,
            flags: MessageFlags.Ephemeral,
          });
          return;
        }
        bakaCooldown.set(interaction.user.id, now);
        const target = interaction.options.getUser('nguoi', true);
        const { next, count } = incrementBaka(gData, target.id);
        saveGuild(guildId, next);
        await interaction.reply(`💢 <@${target.id}> bị **Baka**! Tuần này: **${count} lần**.`);
        return;
      }
      const top = getTopBaka(gData);
      if (top.length === 0) {
        await interaction.reply('✨ Tuần này chưa ai bị ghi sổ Baka.');
        return;
      }
      const embed = new EmbedBuilder()
        .setColor(0xec4899)
        .setTitle(`💢 Bảng vàng Baka (${getIsoWeekKey()})`)
        .setDescription(top.map((r, i) => `**#${i + 1}** <@${r.userId}> — **${r.count}** lần`).join('\n'));
      await interaction.reply({ embeds: [embed] });
    }
  };

  const handleButton = async (interaction: ButtonInteraction) => {
    const parts = interaction.customId.split(':');
    if (parts[0] !== 'nino' || parts[1] !== 'reroll') {
      return;
    }
    const roster = lastRosters.get(parts[2]);
    if (!roster) {
      await interaction.reply({ content: 'Danh sách cũ đã hết hạn, hãy gọi `/chiateam` lại.', flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.update({
      embeds: [buildTeamsEmbed(splitIntoTeams(roster.members, roster.teamCount))],
    });
  };

  client.once(Events.ClientReady, async (readyClient) => {
    console.log(`[nino] Online as ${readyClient.user.tag}`);
    void syncBotAvatarOnce(readyClient, 'nino', opts.avatarPath, opts.avatarStatePath);
    try {
      await registerBotGlobalCommands(
        opts.token,
        readyClient.user.id,
        ninoCommandDefinitions,
        opts.guildId,
      );
      console.log(`[nino] Registered ${ninoCommandDefinitions.length} global slash commands.`);
    } catch (error) {
      console.warn('[nino] Command register failed:', error instanceof Error ? error.message : error);
    }
  });

  client.on(Events.InteractionCreate, (interaction) => {
    if (interaction.isChatInputCommand()) {
      void handleSlash(interaction).catch((error) => {
        console.error('[nino] Slash error:', error);
      });
    } else if (interaction.isButton()) {
      void handleButton(interaction).catch((error) => {
        console.error('[nino] Button error:', error);
      });
    }
  });

  await client.login(opts.token);
  return {
    name: 'nino',
    stop: () => {
      client.destroy();
    },
  };
}
