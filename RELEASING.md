# Releasing NachoGit

Pushing a `v*` tag runs [the Release workflow](.github/workflows/release.yml). It builds NachoGit for macOS (one universal build for Apple Silicon and Intel), Windows (NSIS `setup.exe` and `.msi`) and Linux (AppImage, `.deb` and `.rpm`), and uploads them to a **draft** GitHub Release with notes from the commits since the last tag. Nothing reaches users until you publish the draft.

## One-time setup: the updater key

NachoGit's updater installs only updates signed with your private key. Make the key pair once, on your own machine:

```bash
pnpm tauri signer generate -w ~/.tauri/nachogit.key
```

Give it a password when asked. That writes the private key to `~/.tauri/nachogit.key` and the public key to `~/.tauri/nachogit.key.pub`.

1. Put the **public** key (the whole contents of `nachogit.key.pub`, one line) in `src-tauri/tauri.conf.json` as `plugins.updater.pubkey`, and commit it. The Release workflow refuses to run while the placeholder is there.
2. In the repository's **Settings → Secrets and variables → Actions**, add two repository secrets:
   - `TAURI_SIGNING_PRIVATE_KEY`: the contents of `nachogit.key`
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: its password
3. Back up the private key and password somewhere safe, such as a password manager. If you lose them, copies of NachoGit already installed can never update themselves again; their users would have to download a new version by hand.

The workflow also needs to create releases. Its jobs ask for `contents: write`; if the repository or organization limits workflow permissions to read-only, allow read and write under **Settings → Actions → General → Workflow permissions**.

## Cutting a release

1. **Bump the version** on a branch. This sets it in `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and `Cargo.lock`:

   ```bash
   pnpm set-version 0.2.0
   ```

   Use a plain `major.minor.patch` version. Windows' `.msi` can't take a pre-release such as `0.2.0-beta.1`; only a numeric one such as `0.2.0-1` works.

2. **Merge it.** Open a pull request ("Release 0.2.0"); CI checks that the three version numbers agree. Merge it into `main`.

3. **Tag the merge commit and push the tag:**

   ```bash
   git switch main && git pull
   git tag -a v0.2.0 -m "NachoGit 0.2.0"
   git push origin v0.2.0
   ```

   The tag must be `v` followed by the version, or the workflow stops before building.

4. **Wait for the Release workflow** (about 15–25 minutes) under the repository's Actions tab. If a build fails for a passing reason, such as a network error, use **Re-run failed jobs**: the reruns upload to the same draft.

5. **Check the draft** under Releases. It should have:
   - macOS: a universal `.dmg`, plus the `.app.tar.gz` the updater downloads and its `.sig`
   - Windows: the NSIS `-setup.exe` and the `.msi`, each with a `.sig`
   - Linux: the `.AppImage` with its `.sig`, the `.deb` and the `.rpm`
   - `latest.json`, which lists the updater bundles and their signatures

   Edit the notes if you like: group the commits, drop the noise, credit contributors.

6. **Publish the release.** That makes it the latest release, so `releases/latest/download/latest.json` points at it and running copies of NachoGit offer the update the next time they start.

## If something goes wrong

- **Wrong tag, or the build needs a fix:** delete the draft release, delete the tag (`git push --delete origin v0.2.0` and `git tag -d v0.2.0`), fix things on `main`, and tag again.
- **A published release is broken:** publish a new patch release. Don't delete the published one before its replacement is out: the updater reads `latest.json` from whichever release is latest.
