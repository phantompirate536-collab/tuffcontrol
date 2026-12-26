# TuffControl server

One small Node.js web service for Render. It does two jobs:

1. **Control relay** (WebSocket at `/ws`): every TuffClient PC connects out to it,
   says its PC name and the shared `CLIENT_KEY`, and gets its state pushed:
   `enabled`, `disabled` or `locked`.
2. **Discord bot** with the slash commands `/disable`, `/enable`, `/lock`, `/status`.
   Only server Administrators or the roles in `ADMIN_ROLE_IDS` can use them.

## 1. Put this folder on GitHub

Render deploys from a GitHub repository.

1. Make a GitHub account if you do not have one.
2. Make a new empty repository (for example `tuffcontrol`).
3. On the repository page, click **Add file -> Upload files** and drag in the
   files from this folder: `package.json`, `package-lock.json`, `server.js`,
   `relay.js`, `README.md`, `.gitignore` (not `node_modules`). Click **Commit
   changes**.

## 2. Make the Discord bot

1. Open <https://discord.com/developers/applications> and click **New Application**.
2. Open **General Information** and copy the **Application ID**.
3. Open **Bot**, click **Reset Token** and copy the token. This is `DISCORD_TOKEN`.
   Do not put it in the repository; it goes in Render's environment settings.
4. Invite the bot to your server with this address (`YOUR_APP_ID` replaced):

   `https://discord.com/api/oauth2/authorize?client_id=YOUR_APP_ID&permissions=2048&scope=bot%20applications.commands`

5. Optional: in Discord, turn on **Settings -> Advanced -> Developer Mode**, then
   right-click your server -> **Copy Server ID** (`GUILD_ID`). With `GUILD_ID` set,
   the slash commands show up at once instead of within an hour.

## 3. Create the Render web service

1. In the Render dashboard: **New -> Web Service** and connect the GitHub repo.
2. Use these settings:
   - **Name:** `tuffcontrol` (this gives `https://tuffcontrol.onrender.com`)
   - **Language:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** Free
3. Under **Environment**, add:
   - `DISCORD_TOKEN` = the bot token
   - `CLIENT_KEY` = a secret word you make up (the PCs send the same one)
   - `GUILD_ID` = your server id (optional, but recommended)
   - `ADMIN_ROLE_IDS` = role ids that may use the commands, separated by commas
     (optional; Administrators always can)
4. Click **Deploy Web Service**. When the status is **Live**, open
   `https://<name>.onrender.com` in a browser. You should see
   `TuffControl is running. PCs online: 0`.

The free instance sleeps after 15 minutes without traffic. A PC that is running
TuffClient keeps it awake (the relay sends a ping every 20 seconds and the PC
answers). When no PC is on, the Discord bot is offline; the first PC that opens
TuffClient wakes the server (about one minute), and the bot comes back. Opening
the server address in a browser also wakes it.

## 4. Point the PCs at the server

Next to `TuffClient.exe` (and next to `TuffClient2.exe` on the other PC), create
a file called `control.txt`:

```
url wss://tuffcontrol.onrender.com/ws
pc Leo-PC
key your-CLIENT_KEY
```

- `pc` is the name shown in Discord. Use letters, numbers, `-`, `_` and spaces only.
- `key` is the same `CLIENT_KEY` you set on Render.
- Without `control.txt`, the client works as before (no remote control).
- The client remembers the last state on the PC, so a lock stays after the server
  sleeps or the client restarts. The next connection replaces it with the server's state.

## Commands in Discord

- `/disable pc:<name>` - aim assist, ESP and the overlay stop until `/enable`.
- `/lock pc:<name>` - the whole client refuses to run until `/enable`.
- `/enable pc:<name>` - normal use again (also unlocks).
- `/status` - list every PC with its state and if it is online.

## Local test

In PowerShell, from this folder:

```
npm install
$env:CLIENT_KEY = "test"; node server.js
```

Without `DISCORD_TOKEN` only the relay runs, which is enough to test a PC.
