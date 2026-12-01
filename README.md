# Joey's TouchTunes Hits

Live at https://wholetthedogsoutwhowhowho.com

- `src/site.html`: the whole website (game log, stats, PIN pad)
- `src/index.js`: the Cloudflare Worker that serves the site and stores plays in the D1 database
- `wrangler.jsonc`: Cloudflare settings (database, domains)

Pushing to `main` deploys automatically through Cloudflare Workers Builds.
The PIN is the `SECRET` secret in Cloudflare and is never stored in this repo.
