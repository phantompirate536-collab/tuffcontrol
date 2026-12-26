'use strict';

// TuffControl — one Render web service that runs two things:
//   1. the WebSocket relay the TuffClient PCs connect to (see relay.js), and
//   2. the Discord bot with /disable, /enable, /lock and /status.
//
// Environment variables (set them in the Render dashboard):
//   DISCORD_TOKEN    bot token from the Discord Developer Portal (required for Discord)
//   CLIENT_KEY       shared secret the PCs send in their hello (required)
//   GUILD_ID         your Discord server id (optional; makes slash commands appear at once)
//   ADMIN_ROLE_IDS   comma separated role ids that may use the commands (optional;
//                    server Administrators are always allowed)
//   STATE_FILE       where the states are kept (default: ./state.json)

const http = require('http');
const path = require('path');
const { Relay } = require('./relay');

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const TOKEN = (process.env.DISCORD_TOKEN || '').trim();
const CLIENT_KEY = (process.env.CLIENT_KEY || '').trim();
const GUILD_ID = (process.env.GUILD_ID || '').trim();
const ADMIN_ROLE_IDS = (process.env.ADMIN_ROLE_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, 'state.json');

if (!CLIENT_KEY) {
  console.error('CLIENT_KEY is not set. Add it to the environment and start again.');
  process.exit(1);
}

const relay = new Relay({ clientKey: CLIENT_KEY, stateFile: STATE_FILE });

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/healthz')) {
    const online = relay.list().filter((p) => p.online).length;
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(`TuffControl is running. PCs online: ${online}\n`);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found\n');
});

relay.attach(server, { path: '/ws' });

server.listen(PORT, () => {
  console.log(`[relay] listening on port ${PORT} (WebSocket path /ws)`);
});

if (!TOKEN) {
  console.error('DISCORD_TOKEN is not set: relay only, the Discord bot is disabled.');
} else {
  startBot();
}

function startBot() {
  const {
    Client,
    GatewayIntentBits,
    SlashCommandBuilder,
    PermissionFlagsBits,
    MessageFlags,
    Events,
  } = require('discord.js');

  const pcOption = (option) =>
    option
      .setName('pc')
      .setDescription('PC name')
      .setRequired(true)
      .setAutocomplete(true);

  const commands = [
    new SlashCommandBuilder()
      .setName('disable')
      .setDescription('Disable TuffClient on a PC (aim and ESP off)')
      .addStringOption(pcOption),
    new SlashCommandBuilder()
      .setName('enable')
      .setDescription('Enable TuffClient on a PC (also unlocks it)')
      .addStringOption(pcOption),
    new SlashCommandBuilder()
      .setName('lock')
      .setDescription('Lock TuffClient on a PC (it will not run)')
      .addStringOption(pcOption),
    new SlashCommandBuilder()
      .setName('status')
      .setDescription('List every PC and its state'),
  ];

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  function isAdmin(interaction) {
    if (!interaction.inGuild || !interaction.inGuild()) return false;
    if (GUILD_ID && interaction.guildId !== GUILD_ID) return false;
    const perms = interaction.memberPermissions;
    if (perms && typeof perms.has === 'function' && perms.has(PermissionFlagsBits.Administrator)) {
      return true;
    }
    if (ADMIN_ROLE_IDS.length === 0) return false;
    const roles = interaction.member && interaction.member.roles;
    let ids = [];
    if (Array.isArray(roles)) ids = roles;
    else if (roles && roles.cache) ids = [...roles.cache.keys()];
    return ids.some((id) => ADMIN_ROLE_IDS.includes(id));
  }

  function autocompleteChoices(typed) {
    const q = String(typed || '').toLowerCase();
    return relay
      .list()
      .filter((p) => p.name.toLowerCase().includes(q))
      .slice(0, 25)
      .map((p) => ({
        name: `${p.name} - ${p.state}${p.online ? '' : ' (offline)'}`.slice(0, 100),
        value: p.name,
      }));
  }

  async function reply(interaction, content) {
    try {
      await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    } catch (err) {
      console.error('[bot] reply failed:', err.message);
    }
  }

  client.on(Events.InteractionCreate, async (interaction) => {
    if (interaction.isAutocomplete()) {
      const focused = interaction.options.getFocused(true);
      const choices = isAdmin(interaction) ? autocompleteChoices(focused.value) : [];
      try {
        await interaction.respond(choices);
      } catch (err) {
        console.error('[bot] autocomplete failed:', err.message);
      }
      return;
    }

    if (!interaction.isChatInputCommand()) return;

    if (!isAdmin(interaction)) {
      await reply(interaction, 'You need an admin role to use this command.');
      return;
    }

    if (interaction.commandName === 'status') {
      const rows = relay.list();
      const lines = rows.length
        ? rows.map((p) => `- ${p.name}: ${p.state} (${p.online ? 'online' : 'offline'})`)
        : ['No PC has connected yet.'];
      await reply(interaction, `**TuffClient PCs**\n${lines.join('\n')}`);
      return;
    }

    const wanted = String(interaction.options.getString('pc') || '').trim();
    const names = relay.names();
    const target = names.find((n) => n.toLowerCase() === wanted.toLowerCase());
    if (!target) {
      await reply(
        interaction,
        wanted
          ? `Unknown PC \`${wanted}\`. Run /status to see the PCs that have connected.`
          : 'Pick a PC name.'
      );
      return;
    }

    const stateByCommand = { disable: 'disabled', enable: 'enabled', lock: 'locked' };
    const state = stateByCommand[interaction.commandName];
    if (!state) return;

    relay.setState(target, state);
    const pc = relay.list().find((p) => p.name === target);

    let text;
    if (state === 'disabled') {
      text = `Disabled TuffClient on **${target}**.`;
    } else if (state === 'locked') {
      text = `Locked **${target}**. TuffClient will not run there until you run /enable.`;
    } else {
      text = `Enabled TuffClient on **${target}**.`;
    }
    if (pc && !pc.online) {
      text += ' The PC is offline; it gets this state when it next connects.';
    } else {
      text += ' Sent to the PC now.';
    }
    console.log(`[bot] ${interaction.user.tag} set ${target} to ${state}`);
    await reply(interaction, text);
  });

  client.once(Events.ClientReady, async (c) => {
    console.log(`[bot] logged in as ${c.user.tag}`);
    try {
      const body = commands.map((cmd) => cmd.toJSON());
      if (GUILD_ID) {
        const guild = await c.guilds.fetch(GUILD_ID);
        await guild.commands.set(body);
        console.log(`[bot] registered slash commands in guild ${GUILD_ID}`);
      } else {
        await c.application.commands.set(body);
        console.log('[bot] registered global slash commands (Discord can take up to an hour to show them)');
      }
    } catch (err) {
      console.error('[bot] command registration failed:', err.message);
    }
  });

  client.login(TOKEN).catch((err) => {
    console.error('[bot] login failed:', err && err.message ? err.message : err);
  });
}

function shutdown() {
  relay.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
