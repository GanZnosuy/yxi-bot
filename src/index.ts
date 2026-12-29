import { constants as osConstants, setPriority } from 'node:os';
import { dirname, join } from 'node:path';
import { generateDependencyReport } from '@discordjs/voice';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import { VoiceAnnouncerManager } from './announcer.js';
import { createInteractionHandler, registerCommands } from './commands.js';
import { loadConfig } from './config.js';
import { startHealthServer, type HealthServerHandle } from './healthServer.js';
import { SettingsStore } from './store.js';
import { startBotSuite, type BotSuiteHandle } from './suite/suiteRunner.js';
import { checkFfmpeg } from './tts.js';

async function resolveFfmpegPath(preferred: string): Promise<{ path: string; version: string }> {
  try {
    const version = await checkFfmpeg(preferred);
    return { path: preferred, version };
  } catch {
    const mod = (await import('ffmpeg-static')) as unknown as { default?: string | null };
    const staticPath = mod.default;
    if (!staticPath) {
      throw new Error(`ffmpeg not found at "${preferred}" and ffmpeg-static binary is unavailable.`);
    }
    const version = await checkFfmpeg(staticPath);
    return { path: staticPath, version };
  }
}

async function main(): Promise<void> {
  try {
    setPriority(0, osConstants.priority.PRIORITY_ABOVE_NORMAL);
  } catch {
    // Ignore if OS restricts process priority elevation.
  }
  const config = loadConfig();

  if (config.suiteOnly) {
    let isReady = false;
    let suiteHandle: BotSuiteHandle | null = null;
    let healthServer: HealthServerHandle | null = null;
    if (config.port !== undefined) {
      healthServer = await startHealthServer(config.port, () => ({
        ready: isReady,
        activeGuilds: suiteHandle?.getActiveBots().length ?? 0,
      }));
      console.log(`Health server listening on port ${healthServer.port}`);
    }
    suiteHandle = await startBotSuite(config);
    const active = suiteHandle.getActiveBots();
    if (active.length === 0) {
      if (healthServer) {
        await healthServer.close().catch(() => {});
      }
      throw new Error('No suite bots came online in SUITE_ONLY mode.');
    }
    isReady = true;
    console.log(`Bot suite standalone online: ${active.join(', ')}`);

    let shuttingDown = false;
    const shutdownSuite = async () => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      console.log('Shutting down standalone bot suite...');
      suiteHandle?.stopAll();
      if (healthServer) {
        await healthServer.close().catch(() => {});
      }
      process.exit(0);
    };
    process.once('SIGINT', () => void shutdownSuite());
    process.once('SIGTERM', () => void shutdownSuite());
    process.on('unhandledRejection', (reason) => {
      console.error('Unhandled rejection:', reason);
    });
    return;
  }

  const ffmpeg = await resolveFfmpegPath(config.ffmpegPath);
  console.log(`ffmpeg ready (${ffmpeg.path}): ${ffmpeg.version}`);

  if (!generateDependencyReport().includes('@snazzah/davey')) {
    console.warn('Warning: @snazzah/davey not detected in voice dependency report.');
  }

  const store = new SettingsStore(config.dataFile);
  const manager = new VoiceAnnouncerManager(store, {
    ffmpegPath: ffmpeg.path,
    ttsLang: config.ttsLang,
    idleLeaveMs: config.idleLeaveMs,
    cacheDir: join(dirname(config.dataFile), 'audio-cache'),
  });

  let isReady = false;
  let suiteHandle: BotSuiteHandle | null = null;
  let healthServer: HealthServerHandle | null = null;
  if (config.port !== undefined) {
    healthServer = await startHealthServer(config.port, () => ({
      ready: isReady,
      activeGuilds: manager.getActiveGuildCount(),
    }));
    console.log(`Health server listening on port ${healthServer.port}`);
  }

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  });

  const onInteraction = createInteractionHandler(
    store,
    manager,
    {
      baseUrl: config.museBaseUrl,
      model: config.museModel,
      apiKey: config.museApiKey,
      apiKeyFile: config.museApiKeyFile,
      timeoutMs: config.museTimeoutMs,
      imageProvider: config.imageProvider,
      pollinationsApiKey: config.pollinationsApiKey,
    },
    config.discordClientId,
    { aiMode: config.aiMode },
  );

  client.once(Events.ClientReady, async (readyClient) => {
    isReady = true;
    console.log(`Voice Announcer Bot online as ${readyClient.user.tag}`);
    void manager.prewarmAll(readyClient.guilds.cache).catch((error) => {
      console.warn('Warning: audio pre-warm failed:', error);
    });
    void startBotSuite(config)
      .then((handle) => {
        suiteHandle = handle;
      })
      .catch((error) => {
        console.error('Warning: bot suite startup error:', error);
      });
    try {
      await registerCommands(config);
    } catch (error) {
      console.error('Warning: auto command registration failed:', error);
    }
  });

  client.on(Events.GuildCreate, (guild) => {
    console.log(`Joined new guild: ${guild.name} (${guild.id})`);
    void manager.getOrCreate(guild.id).prewarmTawaClips();
  });

  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    manager.getOrCreate(oldState.guild.id).handleVoiceStateUpdate(oldState, newState);
  });

  client.on(Events.InteractionCreate, (interaction) => {
    onInteraction(interaction).catch((error) => {
      console.error('Unhandled interaction error:', error);
    });
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log('Shutting down voice announcer bot...');
    suiteHandle?.stopAll();
    manager.stopAll();
    if (healthServer) {
      await healthServer.close().catch(() => {});
    }
    client.destroy();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection:', reason);
  });

  await client.login(config.discordToken);
}

main().catch((error) => {
  console.error('Fatal startup error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
