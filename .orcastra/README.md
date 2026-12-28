# Orcastra fork of Nakama

Branch `orcastra` = upstream release + Orcastra changes (ORCA SSO, Grok client
version, own update channel). Version format: `X.Y.Z-orca.N` on upstream X.Y.Z.

## Release (auto-deployed to nakama.orcastra.io within 1 hour)

1. Commit to `orcastra`, run `bun run check:ci`.
2. Tag: `git tag vX.Y.Z-orca.N && git push origin orcastra vX.Y.Z-orca.N`.
3. Write `X.Y.Z-orca.N` to `.orcastra/VERSION`, commit, push `orcastra`.
   The updater sees the file, builds tag `vX.Y.Z-orca.N` on the server, backs
   up the data, switches, and restores the old version if it is not healthy.

Push the tag before the VERSION file: the updater builds from the tag.

## Take a new upstream release

Settings → Version shows "Upstream X.Y.Z · not merged yet".

1. `git fetch upstream --tags && git rebase vX.Y.Z` (or merge) on `orcastra`.
2. Run the tests, then release `X.Y.Z-orca.1` as above.

## Server (central3, Incus container `nakama`, `/opt/nakama`)

- `.env`: `NAKAMA_VERSION` (written by the updater), `COMPOSE_PROFILES=updater`.
- Progress: Settings → Version, or `docker compose logs updater`.
- Manual rollback: Settings → Version → Previous versions → Restore.
- Stop auto updates: remove `NAKAMA_UPDATER_AUTO_URL` from the override, `docker compose up -d updater`.
