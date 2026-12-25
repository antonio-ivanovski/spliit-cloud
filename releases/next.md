Welcome to `vNEXT`! One or two sentences on what this release is about.

## Highlights

- Headline one

### Headline one

A short paragraph per headline, with a screenshot where it helps.

![caption](./assets/next/shot.webp)

## What's Changed

### 🚨 Breaking Changes

- API clients calling `groups.delete` should read `scheduledDeletionAt` instead of `deleted: true` and keep the group available for export until deletion. (`TBD` by @antonio-ivanovski)

### 🚀 Features

- Either friend can now schedule deletion of one-to-one expenses. All groups stay read-only for seven days so members can export their records and admins can cancel deletion, even with outstanding balances. Thanks @hundertzwoelf for opening [#152](https://github.com/antonio-ivanovski/spliit-cloud/issues/152). (`TBD` by @antonio-ivanovski)
- MCP clients without an interactive card can now create expenses after approval in chat or a confirmation form. Reconnect to refresh the tools ([#176](https://github.com/antonio-ivanovski/spliit-cloud/issues/176), thanks @yhterrance). (`TBD` by @TBD)
- New expenses now open with the title field focused, and Enter in the title moves to the amount for faster manual entry, while copies, settlements, imports, and other prefilled flows keep their existing focus behavior ([#171](https://github.com/antonio-ivanovski/spliit-cloud/issues/171), thanks @eikaramba). (`TBD` by @TBD)
- Apps connected through OAuth can now work with budgets, invite links, expense document uploads and receipt or voice scanning. Each has its own scope on the consent screen, and email invitations stay browser-only ([#174](https://github.com/antonio-ivanovski/spliit-cloud/issues/174), thanks @sundowndev). (`TBD` by @TBD)
- The CSV expense importer now links to the group importer for Splitwise or other app exports, where expenses can be added to an existing group with their original splits ([#173](https://github.com/antonio-ivanovski/spliit-cloud/issues/173), thanks @kedsouza2025). (`TBD` by @TBD)
- Choose one friend to record an expense directly in their ledger, or split it among several friends without creating a group, even if invitations are pending or ledgers use different currencies. You can review exchange rates before saving, change who’s included, and repeat or duplicate shared expenses ([#170](https://github.com/antonio-ivanovski/spliit-cloud/issues/170), thanks @natekspencer). (`TBD` by @antonio-ivanovski)
- Group admins can now choose whether the balances page opens in Simplified or Direct mode by default; members can also switch between Simplified (fewest transfers) and Direct (who owes whom from shared expenses) on each visit. (`TBD` by @TBD)

### 🐛 Bug fixes

- Friend ledger invite links can now be regenerated and resent from Settings or the pending invite callout on the group page, so expired or misplaced links remain recoverable. (`TBD` by @TBD)
- Install guidance now matches the user's iOS version and browser, and Android browsers show their actual install menu steps instead of a Chrome-only prompt. Notifications settings now opens those install steps when iPhone or iPad push needs a Home Screen app, including when Spliit is open in an in-app browser. (`TBD` by @antonio-ivanovski)
- Guest account deletion no longer sends email to synthetic addresses or claims a confirmation email was sent. (`TBD` by @TBD)
- Password reset from the sign-in flow now completes on Docker Compose deployments: the web container forwards the reset form submission to the API instead of rejecting it with 405 ([#175](https://github.com/antonio-ivanovski/spliit-cloud/issues/175), thanks @yhterrance). (`TBD` by @TBD)
- OIDC discovery now succeeds against TLS endpoints that only allow the post-quantum `X25519MLKEM768` group, so external identity providers are no longer skipped on those deployments ([#182](https://github.com/antonio-ivanovski/spliit-cloud/issues/182), thanks @David-Nahorniak). (`TBD` by @TBD)

**Full Changelog**: TBD
