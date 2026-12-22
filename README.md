# PVA Number Bot

A Discord bot for buying US 20-minute phone numbers from a shared [PVADeals](https://app.pvadeals.com/developers) account and receiving their SMS codes in a channel.

![Banner: US numbers. Pick a website, get a code.](assets/banner.png)

- A panel of favourite websites with live prices and stock, plus search
- A price confirmation before every purchase, and no double charges if PVADeals stops answering
- Codes posted in the channel, pinging the buyer
- Swaps, refunds and reuse, limited to the buyer and admins
- Swap offers timed by how long each website's codes usually take
- Spending per person, a purchase log, low balance warnings and a pause switch

It has been tested against a fake PVADeals service, but not yet with real purchases.

## Usage

Requires Node.js 24 or newer, which runs the TypeScript directly. Follow the [setup guide](docs/setup.md) to create the Discord bot and fill in `.env`.

| Command | |
|---|---|
| `npm start` | Run the bot |
| `npm run trial` | Run it with a fake PVADeals, without spending anything |
| `npm test` | Run the tests |
| `npm run check` | Check the types |

Admins manage the bot in Discord with `/favourite add`, `/favourite remove`, `/usage`, `/pause`, `/resume` and `/panel`.

The [design notes](docs/design.md) explain how it works and why.
