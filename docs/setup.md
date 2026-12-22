# Setup

Start with a trial on your own computer. It uses your Discord server but a fake PVADeals, so nothing is spent.

## 1. Create the Discord bot

1. In the [Discord developer portal](https://discord.com/developers/applications), choose **New Application**.
2. On **General Information**, upload `assets/avatar.png` as the icon and copy the **Application ID**.
3. On **Bot**, choose **Reset Token** and copy the token. No privileged intents are needed.
4. Add the bot to your server by opening this address with your Application ID in place of `APP_ID`:

   `https://discord.com/oauth2/authorize?client_id=APP_ID&scope=bot+applications.commands&permissions=101376`

## 2. Prepare the server

1. Create a buyer role and an admin role. Admins don't need the buyer role.
2. Turn on **Allow anyone to @mention this role** for the admin role, so that alerts notify admins.
3. Create a numbers channel and a log channel. In both, allow the bot to **View Channel**, **Send Messages**, **Attach Files** and **Read Message History**.
4. Limit the numbers channel to the buyer and admin roles. Everyone who can read it can see active codes.
5. Turn on **Advanced > Developer Mode** in your Discord settings. You can then right-click the server, a channel or a role to copy its ID.

## 3. Fill in the settings

Copy `.env.example` to `.env` and fill it in.

| Setting | Value |
|---|---|
| `DISCORD_TOKEN` | The token from step 1 |
| `PVADEALS_API_KEY` | From PVADeals, under **Settings > API Keys**. Not needed for a trial. |
| `DISCORD_SERVER_ID`, `NUMBERS_CHANNEL_ID`, `LOG_CHANNEL_ID`, `BUYER_ROLE_ID`, `ADMIN_ROLE_ID` | The IDs from step 2 |
| `TIME_ZONE` | Decides when a day starts in `/usage`, such as `America/New_York` |
| `LOW_BALANCE` | Admins are warned below this many dollars |
| `DATA_DIR` | Where the database is kept |

## 4. Try it out

With [Node.js](https://nodejs.org) 24 or newer:

```
npm install
npm run trial
```

Use `/favourite add` to fill the panel, then buy something:

- **Airbnb** sends a code after 15 seconds.
- **Website B** never sends one, so a swap is offered after 4 minutes.
- **Website C** never sends one either, and refuses early refunds.

Then run `npm start` to use the real service. Buy one cheap number first, since this spends real money.

## 5. Host it

Any host that keeps a Node.js process running will do. On [Railway](https://railway.com):

1. Start a project from this GitHub repository.
2. Add the settings from step 3 under **Variables**, with `DATA_DIR` set to `/data`.
3. Add a volume mounted at `/data`. Without it, every update loses the favourites, history and active numbers.
4. Run a single copy, and stop the one on your computer. Two copies would both answer every button.
