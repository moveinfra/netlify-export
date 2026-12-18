# netlify-export

[![test](https://github.com/moveinfra/netlify-export/actions/workflows/test.yml/badge.svg)](https://github.com/moveinfra/netlify-export/actions/workflows/test.yml)

Status: built from the API documentation and tested against a fake API; not yet run against a real Netlify account.

Read a [Netlify](https://www.netlify.com) site and write down what is in it, in a form a person can read and another host can use:

- `inventory.md`: the site (Git repository and branch, base directory, build command, publish directory, functions directory and region, framework, last published deploy), functions and scheduled functions, forms with submission counts, Netlify DB, the custom domain and domain aliases, and variable names per deploy context (production, deploy-preview, branch-deploy, dev) with their scopes
- `inventory.json`: the same data, for scripts
- `docker-compose.yml` and `.env.example` per deploy context: a draft that runs the site somewhere else. Netlify DB becomes a Postgres container and `NETLIFY_DATABASE_URL` points at it
- `terraform/`: the site's settings as Terraform for the [Netlify provider](https://registry.terraform.io/providers/netlify/netlify/latest), with `import` blocks, so `terraform plan` shows whether the export matches what runs. Secrets become sensitive variables

It also runs as an MCP server, so Claude or another agent can read a Netlify site and plan the move with you.

**Read-only.** It only sends GET requests. Nothing on Netlify is created, changed, redeployed or deleted. The site password, deploy hook URL and hook tokens that the API returns with the site are never copied into the output, and the Netlify DB connection string endpoint is never called.

**Secrets stay hidden by default.** Variable names are kept. Values are shown when they have a shape no credential has (a port number, `true`, `production`, a file path) and the name doesn't sound secret. Everything else becomes `••••` and ends up as an empty entry in `.env.example`. Variables marked secret in Netlify are always `••••`, with or without `--show-values`. Use `--show-values` in the CLI to put the other values into the files. The MCP server has no such option, so hidden values never reach the agent.

Built by [MoveInfra](https://moveinfra.eu), where we move companies off US clouds to EU ones. Not affiliated with Netlify.

One of a family of exporters with the same output format ([moveinfra.inventory/v1](https://github.com/moveinfra/paas-export-core/blob/main/FORMAT.md)): Railway, Heroku, Render, Fly.io, DigitalOcean App Platform, Supabase, Vercel, Netlify. See [paas-export-core](https://github.com/moveinfra/paas-export-core).

## Use

Node 20 or newer.

```sh
export NETLIFY_AUTH_TOKEN=...              # app.netlify.com/user/applications#personal-access-tokens
npx netlify-export projects                # site ids and names
npx netlify-export export <site>           # id or name; writes ./netlify-export-<name>/
npx netlify-export show <site>             # inventory to stdout (--json for JSON)
```

Options: `--env production` for one deploy context (default: production, deploy-preview, branch-deploy, dev), `--out <dir>`, `--show-values`.

Token lookup, first found wins: `NETLIFY_AUTH_TOKEN`, then the Netlify CLI's `config.json` after `netlify login` (`~/Library/Preferences/netlify/config.json` on macOS, `~/.config/netlify/config.json` on Linux).

## MCP server

```sh
claude mcp add -s user netlify-export -e NETLIFY_AUTH_TOKEN=... -- npx -y netlify-export mcp
```

Claude Desktop, Cursor and other clients:

```json
{
  "mcpServers": {
    "netlify-export": {
      "command": "npx",
      "args": ["-y", "netlify-export", "mcp"],
      "env": { "NETLIFY_AUTH_TOKEN": "..." }
    }
  }
}
```

| Tool | What it does |
|---|---|
| `netlify_projects` | Sites the token can see |
| `netlify_inventory` | One site as Markdown or JSON |
| `netlify_compose` | docker-compose draft and `.env.example` for one deploy context |
| `netlify_terraform` | The site's settings as Terraform with import blocks |

## How a Netlify site is described

- One service per site. A site with functions or a server-rendered framework (Next.js, Nuxt, Remix, SvelteKit, Astro with SSR...) is an app built from the repo: on another host it runs as a Node server in a container, and the functions become routes of that server or a small container of their own. Anything else is a static site: build it the same way and serve the publish directory.
- Scheduled functions become cron services with the same schedule.
- Forms are listed with their submission counts. The new host needs a form backend; export the submissions first.
- Redirects, headers and edge functions live in `netlify.toml`, `_redirects` and `_headers` in the repo and move with the code.

## What the Terraform covers

The Netlify provider cannot create sites, only manage settings of existing ones. The Terraform adopts the settings of the site that exists; to use it for a new site, create the site first (UI, CLI or API) and put its id into `site_id`.

| Resource | Import ID |
|---|---|
| `netlify_site_build_settings` (build command, publish, base and functions directories, production branch, functions region, build image, pretty URLs) | `site_id` |
| `netlify_site_domain_settings` (custom domain, aliases, branch deploy and deploy preview domains) | `site_id` |
| `netlify_environment_variable`, one per key with its values per context, scopes, `secret_values` for secret variables | `team_id:site_id:KEY` |

Not covered, listed in `terraform/NOTES.md`: values of secret variables (the API does not return them; put them into `terraform.tfvars`, until then `terraform plan` shows a change), variables set by Netlify DB, team-level variables, forms, functions, and everything in `netlify.toml`.

## Tests

```sh
npm test
```

Runs the CLI and MCP server against a fake Netlify API with a sample site (Next.js with functions, a scheduled function, a form, a custom domain with an alias, Netlify DB, plain, branch-specific and secret variables), fails if a secret from the sample shows up in any output, checks that secret variables and the credential fields of the site object never appear even with `--show-values`, and runs `terraform validate` on the generated Terraform when Terraform is installed.

## Releasing

Bump the version in `package.json` and `server.json` (twice), then push a tag `vX.Y.Z`. The release workflow checks the versions match, runs the tests and publishes to npm (trusted publishing, no token) and the MCP registry.

## License

Apache-2.0
