# TerraGrade terrain proxy

A small Cloudflare Worker that lets the TerraGrade site read terrain services it can't reach from the browser:

| Service | Why it needs the proxy |
|---|---|
| England, Environment Agency 1 m lidar composite | the service doesn't allow browser requests (no CORS) |
| Denmark, DHM/Terræn 0.4 m lidar (Dataforsyningen) | needs a token; the token stays on the proxy |
| Copernicus GLO-30 (worldwide, 30 m) | the bucket doesn't allow browser requests; used before the old worldwide tiles |
| Any other terrain service | used as a second try if a direct request is refused |

The site works without it. If the proxy is not set up or is down, every request goes straight to the service as before.

The Worker only talks to the terrain hosts listed in `src/index.ts`, only answers the TerraGrade site (and
localhost), only passes GET requests, and never forwards cookies or browser headers. Answers are cached by
Cloudflare for a week. The free Workers plan (100,000 requests a day) is plenty.

## Set it up (once, about 10 minutes, all in the browser)

1. **Cloudflare account.** Sign up free at https://dash.cloudflare.com/sign-up. Open **Workers & Pages** once so
   Cloudflare gives you a `workers.dev` subdomain.
2. **Account ID.** On the Workers & Pages page, copy the **Account ID** (right-hand side).
3. **API token.** My Profile → API Tokens → Create Token → template **Edit Cloudflare Workers** → your account →
   Continue → Create. Copy the token (it is shown once).
4. **GitHub secrets.** In the TerraGrade repo: Settings → Secrets and variables → Actions → **Secrets** → New
   repository secret, twice: `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`.
5. **Deploy.** Actions → **Deploy terrain proxy (Cloudflare Worker)** → Run workflow. When it finishes, the log
   shows the address, like `https://terragrade-proxy.<your-subdomain>.workers.dev`. Open
   `<that address>/health` in a browser: it should say `{"ok":true,...}`.
6. **Tell the site.** Settings → Secrets and variables → Actions → **Variables** → New repository variable
   `TERRAIN_PROXY_URL` = the address from step 5 (no trailing slash). Then Actions → **Test and deploy to GitHub
   Pages** → Run workflow, so the site is rebuilt with it.

### Denmark (optional)

Make a free account at https://dataforsyningen.dk, create a token (Min side → Token), and add it as a repository
secret `DATAFORSYNINGEN_TOKEN`. Run the proxy workflow again. `/health` then shows `"denmark":true`.

## Changing it

- Another terrain host: add it to `ALLOWED_HOSTS` in `src/index.ts` (and to `DATA_APIS` in `vite.config.ts` if the
  site also reads it directly).
- Site moved to another domain: add the origin to `ALLOWED_ORIGINS` in `wrangler.toml`.
- Pushing changes under `proxy/` to `main` redeploys the Worker automatically.

Local try-out: `cd proxy && npx wrangler@4.175.0 dev` (proxy on http://localhost:8787).
