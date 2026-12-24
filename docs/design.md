# Design

The bot lets a small, trusted group share one PVADeals account without leaving Discord. It must never pay twice for one order, lose a code, or leave someone unsure what to do next.

Rentals, bulk orders, other countries, spending limits and topping up are out of scope.

## Structure

| File | Role |
|---|---|
| `pvadeals.ts` | API client: retries, idempotency keys and error meanings |
| `store.ts` | SQLite database: orders, favourites, settings, usage and code times |
| `orders.ts` | Every rule about buying, refunds, swaps and reuse |
| `checker.ts` | Polls active numbers for codes and expiry |
| `catalogue.ts` | Websites on sale, and the balance |
| `screens.ts` | Every message, as Discord components |
| `board.ts` | Keeps the channel matching the database, with the panel at the bottom |
| `interactions.ts` | Buttons, search and commands |
| `discord.ts`, `bot.ts` | Discord access, and startup |

An order goes `buying → waiting → code → done`, or ends as `refunded`, `expired` or `failed`. Reuse takes it from `code` back to `waiting`. It is `unknown` while PVADeals hasn't confirmed whether it was bought. State changes only apply from the expected state, which makes double presses harmless.

## Buying

- The order and its idempotency key are saved before PVADeals is contacted. If there's no answer, the same key is sent again, which can't buy a second number.
- If the result is still unclear, the bot looks for the order among recent ones. Until that settles it, the buyer is told not to buy again.
- PVADeals has no maximum price. The price is checked just before buying, and what was actually charged is what gets shown and logged.
- After 5 failed purchases in a minute the bot stops trying for a while, because PVADeals locks the account after 15.

## Waiting for codes

- The bot polls every 5 seconds. PVADeals can also push codes, but that needs a public address and has no documented way to verify the sender.
- At most 8 numbers are opened per round, to stay under 120 requests a minute. With more waiting, the order list shows which ones changed, and the rest take turns.
- A swap is offered after 4 minutes. Once a website has 20 finished purchases, it is offered when 95% of its codes would have arrived, but always between 2 and 10 minutes.
- Every active number shows a bar with its time left, redrawn each minute.

## Privacy

- Codes are deleted from the database when a number is finished, and are never logged.
- Everyone who can read the numbers channel sees active codes, and every buyer can spend the whole balance. `/pause` is the emergency stop.

## Still to confirm with the real service

- How quickly the order list reflects a new code
- Whether one list request can return 50 orders
- How soon after buying an early refund is allowed
