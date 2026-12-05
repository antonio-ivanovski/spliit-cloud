Welcome to `vNEXT`! One or two sentences on what this release is about.

## Highlights

- Headline one

### Headline one

A short paragraph per headline, with a screenshot where it helps.

![caption](./assets/next/shot.webp)

## What's Changed

### 🚨 Breaking Changes

Omit this section when there are none. Each entry names what breaks,
who is affected, and the exact migration steps.

### 🚀 Features

- The balances page can show debts as Direct instead of Simplified: what each person owes the people they actually shared expenses with, without combining debts across the group. Thanks @Enigma2k8 for opening [#167](https://github.com/antonio-ivanovski/spliit-cloud/issues/167) (`TBD` by @roundworm322)
- New expenses now open with the title field focused, and Enter in the title moves to the amount for faster manual entry, while copies, settlements, imports, and other prefilled flows keep their existing focus behavior ([#171](https://github.com/antonio-ivanovski/spliit-cloud/issues/171), thanks @eikaramba). (`TBD` by @TBD)
- Apps connected through OAuth can now work with budgets, invite links, expense document uploads and receipt or voice scanning. Each has its own scope on the consent screen, and email invitations stay browser-only ([#174](https://github.com/antonio-ivanovski/spliit-cloud/issues/174), thanks @sundowndev). (`TBD` by @TBD)

### 🐛 Bug fixes

- Guest account deletion no longer sends email to synthetic addresses or claims a confirmation email was sent. (`TBD` by @TBD)
- Password reset from the sign-in flow now completes on Docker Compose deployments: the web container forwards the reset form submission to the API instead of rejecting it with 405 ([#175](https://github.com/antonio-ivanovski/spliit-cloud/issues/175), thanks @yhterrance). (`TBD` by @TBD)

**Full Changelog**: TBD
