# CivUp

CivUp runs Civilization VI lobbies, drafts and rated matches. The Discord bot handles commands, results and ratings. The Discord Activity and browser share a web client. The Windows app adds local recordings, game analysis and an in-game pace overlay. The bot and Activity run as separate Cloudflare Workers.

Unofficial fan project, not affiliated with or endorsed by Firaxis Games, 2K or Take-Two Interactive. Civilization and related names, icons and artwork belong to their respective owners and are not covered by this project's license.

See the [player guide](GUIDE.md), [server manual](MANUAL.md) and [autosave analyzer guide](packages/civup-analyzer/guide.md).

## Install

Use [Bun](https://bun.sh/) 1.4.4 and Node.js 24.21.0. Run commands from the repository root. Bun installs dependencies and runs scripts. Vite+ and the Cloudflare tools use Node 24.

```sh
bun install --frozen-lockfile
```

To try the Windows app without a Discord app or Cloudflare account, skip to [Windows app](#windows-app).

## Configure a target

Copy `config/cloudflare-targets.local.example.json` to `config/cloudflare-targets.local.json`. For local development, copy the `standard` entry to a new key named `development`. Replace the placeholders in the target you plan to use. The example is never loaded automatically.

- Set `discord.applicationId`, `discord.publicKey` and `discord.guildId` to your Discord app ID, public key and server ID. Use a separate app for development.
- Set `activityOrigin` to the Activity's HTTPS origin without a trailing slash. Set `botOrigin` to the bot's HTTPS origin if you run the analysis worker.
- Set `accountId`, `d1` and `kv` for your Cloudflare account. For local storage only, use stable dummy IDs: 32 lowercase hex characters each for the account and KV, and a UUID for D1. Set `r2.name` for recording uploads or remove `r2`.
- Keep the Worker names and bindings from the example. To fill test lobbies during development, set `ENABLE_DEBUG_LOBBY_FILL` to `"1"` in `bot.variables` of the `development` target. Never set it on a server with real players.

Create `.local/secrets/development.env` with the bot token from **Bot** and the client secret from **OAuth2** in the [Discord Developer Portal](https://discord.com/developers/applications). Generate a different random value for each of the last three keys, for example by running `bunx @rttnd/gau secret` three times.

```dotenv
DISCORD_TOKEN=
DISCORD_CLIENT_SECRET=
CIVUP_SECRET=
ACCOUNT_AUTH_SECRET=
GAME_ANALYSIS_SECRET=
```

`GAME_ANALYSIS_SECRET` is optional for local development without uploaded recordings. Keep the local JSON and secret files out of Git. Local tools reject app-level `.env` and `.dev.vars` files. Use `CIVUP_LOCAL_TARGETS_FILE` for a different target file.

### Discord settings

1. Enable **Guild Install** with the `applications.commands` and `bot` scopes. Give the bot View Channels, Send Messages, Embed Links, Attach Files and Manage Roles. Place its role above the roles it will manage.
2. Enable Activities and the Web platform. Keep the global **Launch** command. Under **URL Mappings**, map `/` to the Activity hostname without `https://`.
3. Under **OAuth2**, add the Activity origin and `<activityOrigin>/api/account/callback/discord` as redirects. For native Discord voice, also add `http://127.0.0.1/callback`. Keep the app confidential.

## Run locally

Install `cloudflared` and sign in. Replace the example hostnames with two names in your Cloudflare zone.

```sh
cloudflared tunnel create civup-dev
cloudflared tunnel route dns civup-dev bot-dev.example.com
cloudflared tunnel route dns civup-dev activity-dev.example.com
```

Copy `cloudflared.dev.example.yml` to `cloudflared.dev.yml`. Fill in the tunnel ID, credentials path and hostnames. Route the bot to port 8787 and the Activity to 5173. Use the Activity tunnel origin for `activityOrigin`.

```sh
bun scripts/cloudflare-admin.ts migrate --target development --local
bun run dev:new --target development
```

Set Discord's **Interactions Endpoint URL** to the bot tunnel URL. Install the app in your server and register the commands from a second terminal:

```sh
bun scripts/cloudflare-admin.ts register --target development
```

Try `/ping`, `/admin health` and Launch. `bun run dev --target development` reuses the last Activity build. Use `dev:live` for live edits or add `--no-tunnel` if you run the tunnel separately. Local storage lives under `apps/bot/.wrangler/state`.

## Windows app

Install Rust 1.90 or later, the Visual Studio C++ build tools, the Windows SDK and WebView2. For an offline build, leave `CIVUP_TARGET` unset:

```powershell
bun run desktop:build --offline
```

For a connected build, start the services above or use an existing target. For example, in PowerShell:

```powershell
$env:CIVUP_TARGET = 'development'
bun run --cwd apps/desktop dev --dev-app
```

To build an executable for the selected target, run `bun run desktop:build`. It defaults to `standard`. Add `--debug` for a debug build or `--dev-app` for a separate app with its own local data. Tauri prints the output path. Keep `civup-analysis.exe` alongside the app.

Enable recording and choose save folders in Settings. Offline builds can record and analyze local games. Connected builds use the target's Activity origin. Account sign-in opens the system browser and stores credentials in Windows Credential Manager.

Optional native settings go in `apps/desktop/desktop.local.json`. Set `devtools` to `true` for the inspector. For native voice on Windows x64 MSVC, set `discordSocial.sdkRoot` to the Discord Social SDK 1.10.19337 directory. Keep the copied DLL and its notices together. Keep updater signing keys outside the repository.

Replay comparisons are optional for development. Builds read `benchmark-data.json`, `leader-stats-civgg.json`, `guide-data.json` and `win-calibration.json` from `.local/game-data/`. Without those files, the associated comparisons are unavailable. Tests and the gallery use synthetic games. Desktop release packaging requires all four files.

## Deploy your own Workers

Fill the `standard` target with your own production settings and create `.local/secrets/standard.env` with all five keys. Authenticate with `bunx cf auth login` and `bunx wrangler login`, or supply `CLOUDFLARE_API_TOKEN`. To create storage, run `bun run bot:d1:create`, `bun run bot:kv:create` and optionally `bun run bot:r2:create`. Copy the returned IDs into the target.

```sh
bun run secrets both --target standard --dry-run
bun run secrets both --target standard
bun run deploy:prod --print-commands
bun run deploy:prod:full
```

The full deployment migrates remote D1, deploys the bot and Activity, then registers server commands. `deploy:prod` skips registration. Deployments do not upload secrets. Update Discord's endpoint, redirects and URL mapping to match your deployed Workers. For uploaded game analysis, run `bun run bot:analysis --target standard --watch` on a machine that can process recordings.

## Checks and builds

```sh
bun run check
bun run lint
bun run format:check
bun run test
bun scripts/cloudflare-worker.ts build bot --target development
bun scripts/cloudflare-worker.ts build activity --target development
```

Workspace checks and tests include Rust. Activity tests use Vite+/Vitest with the Solid compiler. From `apps/activity`, run `bun run gallery:build` followed by `bun run e2e` for browser tests with Microsoft Edge. Use `e2e:baselines` and `e2e:compare` on the same machine and Edge version for visual comparisons.

After editing `packages/i18n/messages`, run `bun run --filter @civup/i18n compile` and include the generated files.

## License

See [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.txt) for the code, fonts, icons and other assets.
