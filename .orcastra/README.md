# Orcastra fork of Nakama

Branch `orcastra` = upstream release + Orcastra changes (ORCA SSO, Grok client
version, own update channel). Version format: `X.Y.Z-orca.N` on upstream X.Y.Z.

## Release (auto-deployed to nakama.orcastra.io within 1 hour)

1. Commit to `orcastra`, run `bun run check:ci`.
2. Tag and push: `git tag vX.Y.Z-orca.N && git push origin orcastra vX.Y.Z-orca.N`.
   The updater reads the newest `v*-orca.*` tag with `git ls-remote` (no CDN
   cache), builds that tag on the server, backs up the data, switches, and
   restores the old version if it is not healthy. A failed version is not
   retried; push a higher tag.

## Take a new upstream release

Settings → Version shows "Upstream X.Y.Z · not merged yet".

1. `git fetch upstream --tags && git rebase vX.Y.Z` (or merge) on `orcastra`.
2. Run the tests, then release `X.Y.Z-orca.1` as above.

## Server (central3, Incus container `nakama`, `/opt/nakama`)

- `.env`: `NAKAMA_VERSION` (written by the updater), `COMPOSE_PROFILES=updater`.
- Progress: Settings → Version, or `docker compose logs updater`.
- Backups: `pre-upgrade-<version>-<time>.tar.gz` in the data backups, newest 3 kept.
- Manual rollback: Settings → Version → Previous versions → Restore.
- Stop auto updates: set `NAKAMA_UPDATER_AUTO=false` in the override, `docker compose up -d updater`.
