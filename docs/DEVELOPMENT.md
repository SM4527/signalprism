# Development

[← Back to README](../README.md)

```bash
npm install
npm run lint
npm test
npm run e2e
npm run privacy-scan   # same scan as the pre-push hook and CI (npm run privacy is the same script)
```

`npm run fill:returns` (`scripts/fill-returns.ts`) fills the 30- and 90-day returns after filing, the same work as the daily 05:30 ET job: `--dry-run`, `--limit`, `--max-new-tickers`, `--ticker`, `--recompute`. Idempotent; on the sample stack the prices are mock, so it never calls Tiingo.

Dockerfile and compose files live in `docker/`.

`npm run privacy-scan` scans for personal data and the personal ports. The pre-push hook in `scripts/hooks/pre-push` runs it on the commits being pushed and refuses a dirty tracked tree. Enable it once per clone:

```bash
git config core.hooksPath scripts/hooks
```

## Docker images

- `.github/workflows/image.yml` builds and tests the image on amd64 and arm64 for pull requests that touch Docker files, and also publishes it on a `v*` tag.
- `.github/workflows/image-check.yml` is run by hand after a release to pull the public image without signing in and test it.
- `scripts/smoke-image.sh <image>` starts the quick start stack from an image, checks the sample data, then removes the stack (for CI and Codespaces).

## Screenshots

`npm run shots` (it sets `SHOTS=1`; the spec is skipped otherwise) regenerates `docs/screenshots/` from the sample stack on `127.0.0.1:8500`. It needs the sample stack running and Playwright Chromium (`npx playwright install chromium`).

## Demo GIF

`npm run demo` records `docs/demo.gif` from the sample stack only (the signal list with round trips shown, the ACMR ticker page with its valuation card and cluster, then Watchlist, Rules and Status through the top nav, back to the list so it loops). It asserts the SAMPLE DATA banner first, prints the GIF size and four extracted frame paths, records at 10 fps (8 fps if the file is over 5 MB), and exits 1 if it is still over 5 MB. It needs the sample stack running, Playwright Chromium and `ffmpeg` on the PATH.
