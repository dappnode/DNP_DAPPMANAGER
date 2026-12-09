# Migrations package

## Overview

❌ This package has no calls exports.

This package contains migrations that are executed on dappmanager startup.

The Hoodi MEV-Boost relay migration runs at startup. Mainnet will get its own migration when Brain's Mainnet presets are available. The Hoodi handoff stages comma-separated preset IDs in the existing Hoodi Web3Signer's `brain.BUILDER_IDS` environment and applies them through the package environment operation. It reads enabled MEV-Boost's `mev-boost.RELAYS` and maps each URL that matches a supported Hoodi endpoint exactly. Relays without an ePBS preset (for example bloXroute) and malformed URLs are skipped and logged by hostname, never with their public key; the supported relays selected with them are still imported. Other networks currently have no mapping. MEV-Boost, bid limits, and validator client options are left intact.

The handoff only runs while Hoodi MEV-Boost is enabled and has relays selected. If MEV-Boost is disabled or removed before this migration has run, there is nothing to read and the user selects builders in Brain instead. Ship this before users are told to turn MEV-Boost off.

Startup migrations run every time and are not awaited by daemons. The migration registers its own `packagesModified` listener before its initial attempt, with no changes to the staking daemon. It serializes startup and lifecycle retries, skips missing/installing packages, and preserves nonempty staged IDs without another recreation. No signer is provisioned. The installer preserves staged IDs across signer updates, including releases without the variable. Brain alone imports settings for existing validators and manages its database and completion marker; later changes and future validators are outside this handoff.

Brain 0.2.1 and later (Hoodi) contain the import hook; earlier versions ignore `BUILDER_IDS` without consuming the one-time import, so this migration and the signer update can ship in either order. Declaring `BUILDER_IDS: ""` on the Hoodi `brain` service in the signer package is optional. Keep any declared default empty to avoid importing defaults into a new validator database.

## Testing

- Unit tests: `yarn test`
- Integration tests: `yarn test:int`

## Todo

- [ ] Complete the integration tests for the migrations package.
- [ ] Remove legacy migrations
- [ ] Try to remove the `Dockerode` dependency, it should be located only in `docker` modules.

## Contact

- Responsibles:
  - @pablomendezroyo
  - @Marketen
