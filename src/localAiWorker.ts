import { Client, Events, GatewayIntentBits } from 'discord.js';
import { AI_COMMAND_NAMES, handleAiCommand, hasConfiguredAiKey } from './aiCommands.js';
import { loadConfig } from './config.js';
import type { MuseConfig } from './museClient.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const museConfig: MuseConfig = {
    baseUrl: config.museBaseUrl,
    model: config.museModel,
    apiKey: config.museApiKey,
    apiKeyFile: config.museApiKeyFile,
    timeoutMs: config.museTimeoutMs,
    imageProvider: config.imageProvider,
    pollinationsApiKey: config.pollinationsApiKey,
  };

  if (!hasConfiguredAiKey(museConfig)) {
    throw new Error(
      'Khong tim thay API key cua Muse2API (MUSE_API_KEY hoac data/api_key). Hay bat Muse2API hoac cau hinh MUSE_API_KEY.',
    );
  }

  // Guilds intent only: never joins voice channels or registers slash commands.
  const client = new Client({
    intents: [GatewayIntentBits.Guilds],
  });

  client.once(Events.ClientReady, (readyClient) => {
    console.log(
      `Local AI Worker online as ${readyClient.user.tag} -> ${museConfig.baseUrl} (${museConfig.model}, image=${museConfig.imageProvider ?? 'pollinations'})`,
    );
  });

  client.on(Events.InteractionCreate, (interaction) => {
    if (!interaction.isChatInputCommand() || !AI_COMMAND_NAMES.has(interaction.commandName)) {
      return;
    }
    handleAiCommand(interaction, museConfig, config.discordClientId, { aiMode: 'auto' }).catch(
      (error) => {
        console.error('Local AI Worker interaction error:', error);
      },
    );
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log('Shutting down local AI worker...');
    client.destroy();
    process.exit(0);
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection (AI worker):', reason);
  });

  await client.login(config.discordToken);
}

main().catch((error) => {
  console.error('Fatal AI worker startup error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
