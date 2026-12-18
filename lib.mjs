// Read a Netlify site through the REST API and turn it into an inventory you can read, diff,
// or use as the starting point of a move to another host.
// Read-only: every call below is a GET. Nothing is created, changed or deleted on Netlify.
// Fields of the site object that hold credentials (password, deploy hook, hook tokens, the old
// build_settings.env) are never read into the output, and the Netlify DB connection-string
// endpoint is never called.

import { readFileSync, existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { maskVars, dbImage, plainSafe, ref, secret, tfName, HIDDEN } from 'paas-export-core';
import { createRequire } from 'node:module';
const VERSION = createRequire(import.meta.url)('./package.json').version;

export const API = (process.env.NETLIFY_API_URL || 'https://api.netlify.com/api/v1').replace(/\/$/, '');

// Token lookup:
//   NETLIFY_AUTH_TOKEN   personal access token (the name the Netlify CLI reads)
//   config.json of the Netlify CLI after `netlify login`: users.<userId>.auth.token
export function token() {
  if (process.env.NETLIFY_AUTH_TOKEN) return process.env.NETLIFY_AUTH_TOKEN;
  const f = platform() === 'darwin'
    ? `${homedir()}/Library/Preferences/netlify/config.json`
    : `${process.env.XDG_CONFIG_HOME || `${homedir()}/.config`}/netlify/config.json`;
  if (existsSync(f)) {
    try {
      const c = JSON.parse(readFileSync(f, 'utf8'));
      const users = c.users || {};
      const t = users[c.userId]?.auth?.token || Object.values(users).find((u) => u?.auth?.token)?.auth?.token;
      if (t) return t;
    } catch {}
  }
  throw new Error('No Netlify token. Set NETLIFY_AUTH_TOKEN (app.netlify.com/user/applications#personal-access-tokens) or run `netlify login`.');
}

export async function get(path, query = {}) {
  const u = new URL(API + path);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) u.searchParams.set(k, v);
  const res = await fetch(u, { headers: { Authorization: `Bearer ${token()}`, 'user-agent': 'netlify-export' } });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Netlify API ${path}: ${body?.message || `HTTP ${res.status}`}`);
  return body;
}

// Lists paginate with ?page=N&per_page=M; a short page is the last one.
async function pages(path, query = {}) {
  const out = [];
  for (let page = 1; page <= 100; page++) {
    const b = await get(path, { ...query, page, per_page: 100 });
    out.push(...(b || []));
    if (!b || b.length < 100) break;
  }
  return out;
}

export async function listSites() {
  const ss = await pages('/sites', { filter: 'all' });
  return ss.map((s) => ({ id: s.id, name: s.name, workspace: s.account_slug || s.account_name || null }));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function findSite(idOrName) {
  if (UUID.test(idOrName) || idOrName.includes('.')) return get(`/sites/${encodeURIComponent(idOrName)}`);
  const hits = (await pages('/sites', { filter: 'all', name: idOrName })).filter((s) => s.name === idOrName);
  if (!hits.length) throw new Error(`No Netlify site named "${idOrName}" (list them with the projects command)`);
  return get(`/sites/${hits[0].id}`);
}

// Frameworks that serve pages from a server (Netlify runs them as functions). The rest build to files.
const SERVER_FW = /^(next|nuxt|remix|sveltekit|astro|gatsby|solid-start|tanstack-start|react-router|angular|qwik|hydrogen|redwoodjs|nitro)/;
const ENVS = ['production', 'deploy-preview', 'branch-deploy', 'dev'];
const SKIP = /^(NETLIFY|URL|DEPLOY_URL|DEPLOY_PRIME_URL|CONTEXT|BRANCH|HEAD|COMMIT_REF|SITE_ID|SITE_NAME|BUILD_ID)$/;
// Netlify DB (Neon) sets these on the site.
const DB_REF = { NETLIFY_DATABASE_URL: 1, NETLIFY_DATABASE_URL_UNPOOLED: 1 };

export async function inventory(siteId, { environment, showValues = false } = {}) {
  if (!siteId) throw new Error('A site id or name is required (list them with the projects command)');
  const s = await findSite(siteId);
  const notes = [];
  const bs = s.build_settings || {};
  const [vars, teamVars, fnGroups, forms] = await Promise.all([
    get(`/accounts/${encodeURIComponent(s.account_id)}/env`, { site_id: s.id }).catch((e) => { notes.push(`Environment variables not read: ${e.message}`); return []; }),
    get(`/accounts/${encodeURIComponent(s.account_id)}/env`).catch(() => []),
    get(`/sites/${s.id}/functions`).catch(() => []),
    get(`/sites/${s.id}/forms`).catch(() => []),
  ]);
  const siteKeys = new Set(vars.map((v) => v.key));
  const shared = teamVars.filter((v) => !siteKeys.has(v.key));

  const dep = s.published_deploy || null;
  const fw = dep?.framework || null;
  const functions = [...new Set((fnGroups || []).flatMap((g) => g.functions || []).map((f) => f.n || f.name).filter(Boolean))];
  const schedules = dep?.function_schedules || [];
  const isServer = (fw && SERVER_FW.test(fw)) || functions.some((n) => /server-handler|___netlify/.test(n));
  const kind = isServer || functions.length ? 'app-from-repo' : 'static-site';
  const hasDb = vars.some((v) => DB_REF[v.key]);

  // A value for one environment: its own context, else "all". "branch" values are per branch.
  const valueFor = (v, env) => (v.values || []).find((x) => x.context === env) || (v.values || []).find((x) => x.context === 'all');
  const shown = (v, x) => (v.is_secret || x == null ? HIDDEN : maskVars({ [v.key]: x.value ?? '' }, showValues)[v.key]);
  const DB = 'netlify-db';

  const result = {
    exportedAt: new Date().toISOString(),
    project: { id: s.id, name: s.name, description: null, workspace: s.account_slug || s.account_name || null, createdAt: s.created_at || null, updatedAt: s.updated_at || null },
    valuesShown: showValues,
    notes,
    environments: [],
    // What terraform() needs beyond the common format. Values here are only those shown above.
    platformData: {
      accountId: s.account_id,
      build: { command: bs.cmd ?? null, publish: bs.dir ?? null, base: bs.base ?? null, packageDir: bs.package_path ?? null, functionsDir: bs.functions_dir ?? null,
        branch: bs.repo_branch ?? null, stopBuilds: bs.stop_builds ?? null, allowedBranches: bs.allowed_branches ?? null, buildImage: s.build_image ?? null,
        functionsRegion: s.functions_region ?? null, prettyUrls: s.processing_settings?.html?.pretty_urls ?? null, preventNonGitProdDeploys: s.prevent_non_git_prod_deploys ?? null },
      domains: { custom: s.custom_domain || null, aliases: s.domain_aliases || [], branchDeploy: s.branch_deploy_custom_domain || null, deployPreview: s.deploy_preview_custom_domain || null },
      envVars: vars.map((v) => ({ key: v.key, isSecret: !!v.is_secret, scopes: v.scopes || [], managedBy: DB_REF[v.key] ? 'netlify-db' : null,
        values: (v.values || []).map((x) => ({ context: x.context, contextParameter: x.context_parameter || null, value: DB_REF[v.key] ? HIDDEN : shown(v, x) })) })),
    },
  };

  const repo = bs.repo_path || null;
  if (!repo) notes.push('The site is not linked to a Git repository; deploys come from the CLI, drag and drop, or an API client.');
  if (s.password || s.capabilities?.password_protection) notes.push('Visitor password protection may be on; the password is not exported.');
  if (forms.length) notes.push(`Netlify Forms: ${forms.map((f) => `${f.name} (${f.submission_count ?? '?'} submissions)`).join(', ')}. The new host needs a form backend; export submissions first (Forms page or API).`);
  if (shared.length) notes.push(`Team-level variables that also reach this site: ${shared.map((v) => v.key).join(', ')} (in sharedVariables, not in the Terraform).`);
  notes.push('Redirects, headers and edge functions are configured in netlify.toml, _redirects and _headers in the repo; move them with the code.');
  notes.push('Netlify Blobs stores are not listed by the API; check the code for @netlify/blobs.');

  const envList = ENVS.filter((e) => !environment || e === environment);
  if (!envList.length) throw new Error(`No environment "${environment}" (${ENVS.join(', ')})`);
  for (const env of envList) {
    const variables = {};
    const svcNotes = [];
    for (const v of vars) {
      if (SKIP.test(v.key)) continue;
      const x = valueFor(v, env);
      for (const b of (v.values || []).filter((y) => y.context === 'branch')) if (env === 'branch-deploy') svcNotes.push(`\`${v.key}\` has its own value for branch \`${b.context_parameter}\`.`);
      if (!x) continue;
      if (hasDb && DB_REF[v.key]) { variables[v.key] = `postgresql://\${{${DB}.POSTGRES_USER}}:\${{${DB}.POSTGRES_PASSWORD}}@\${{${DB}.PRIVATE_HOST}}:5432/\${{${DB}.POSTGRES_DB}}`; continue; }
      variables[v.key] = shown(v, x);
      if (v.scopes?.length && v.scopes.length < 4) svcNotes.push(`\`${v.key}\` is only available to: ${v.scopes.join(', ')}.`);
    }
    const sharedVariables = {};
    for (const v of shared) { const x = valueFor(v, env); if (x && !SKIP.test(v.key)) sharedVariables[v.key] = shown(v, x); }
    const prod = env === 'production';
    const custom = prod ? [s.custom_domain, ...(s.domain_aliases || [])].filter(Boolean)
      : env === 'branch-deploy' && s.branch_deploy_custom_domain ? [`*.${s.branch_deploy_custom_domain}`]
      : env === 'deploy-preview' && s.deploy_preview_custom_domain ? [`*.${s.deploy_preview_custom_domain}`] : [];
    if (prod) {
      if (fw) svcNotes.push(`Framework: ${fw}.${isServer ? ' Its server part runs as Netlify Functions here; on a new host it runs as a Node server (for Next.js: `next start` or `output: "standalone"`).' : ''}`);
      const own = functions.filter((n) => !/^___netlify|server-handler/.test(n));
      if (own.length) svcNotes.push(`Functions: ${own.join(', ')}${bs.functions_dir ? ` (in \`${bs.functions_dir}\`)` : ''}. Each is an HTTP handler; serve them from the app server or a small container.`);
      if (s.functions_region) svcNotes.push(`Functions region: ${s.functions_region}.`);
      if (dep?.state) svcNotes.push(`Published deploy: ${dep.state}${dep.branch ? ` from \`${dep.branch}\`` : ''}${dep.commit_ref ? ` at ${String(dep.commit_ref).slice(0, 7)}` : ''}.`);
    }
    if (bs.base) svcNotes.push(`Base directory: \`${bs.base}\`.`);
    if (kind === 'static-site') svcNotes.push(`Publish directory: \`${bs.dir || 'framework default'}\`.`);
    const services = [{
      id: s.id, name: s.name, kind, managed: false, plan: s.plan || null, suggestedImage: null,
      source: { repo, branch: prod ? bs.repo_branch || null : null, image: null, rootDirectory: bs.base || null, dockerfilePath: null, configFile: 'netlify.toml' },
      build: { builder: fw ? `netlify/${fw}` : 'netlify', buildCommand: bs.cmd || null },
      run: { startCommand: /^next/.test(fw || '') ? 'npx next start' : null, preDeployCommand: null, cronSchedule: null, replicas: 1, region: s.functions_region || null, sleepWhenIdle: false, healthcheckPath: null, restart: null, restartMaxRetries: null },
      status: prod ? (dep?.state || 'NEVER_DEPLOYED').toUpperCase() : 'n/a',
      lastDeployAt: prod ? dep?.published_at || dep?.created_at || null : null,
      domains: {
        platform: prod ? [{ domain: `${s.name}.netlify.app`, port: kind === 'static-site' ? null : 3000 }] : [],
        custom: custom.map((d) => ({ domain: d, port: kind === 'static-site' ? null : 3000 })),
        tcp: [],
      },
      volumes: [], variables, notes: [...new Set(svcNotes)], fromTemplate: false,
    }];
    if (hasDb) services.push({
      id: `${s.id}:db`, name: DB, kind: 'postgres', managed: true, plan: null, suggestedImage: dbImage('postgres', null),
      source: { repo: null, branch: null, image: null, rootDirectory: null, dockerfilePath: null, configFile: null },
      build: { builder: null, buildCommand: null },
      run: { startCommand: null, preDeployCommand: null, cronSchedule: null, replicas: 1, region: null, sleepWhenIdle: false, healthcheckPath: null, restart: null, restartMaxRetries: null },
      status: 'MANAGED', lastDeployAt: null, domains: { platform: [], custom: [], tcp: [] }, volumes: [],
      variables: { POSTGRES_USER: HIDDEN, POSTGRES_PASSWORD: HIDDEN, POSTGRES_DB: HIDDEN },
      notes: ['Netlify DB (Neon Postgres), found through NETLIFY_DATABASE_URL. The version is not in the API: check it with `SELECT version()` and pin the image to the same major.'],
      fromTemplate: false,
    });
    if (prod) for (const sc of schedules) {
      services.push({
        id: `${s.id}:fn:${sc.name}`, name: `scheduled-${sc.name}`, kind: 'cron', managed: false, plan: null, suggestedImage: null,
        source: { repo, branch: bs.repo_branch || null, image: null, rootDirectory: bs.functions_dir || null, dockerfilePath: null, configFile: 'netlify.toml' },
        build: { builder: 'netlify/functions', buildCommand: null },
        run: { startCommand: null, preDeployCommand: null, cronSchedule: sc.cron, replicas: 1, region: s.functions_region || null, sleepWhenIdle: false, healthcheckPath: null, restart: null, restartMaxRetries: null },
        status: 'SCHEDULED', lastDeployAt: null, domains: { platform: [], custom: [], tcp: [] }, volumes: [],
        variables: Object.fromEntries(Object.keys(variables).map((k) => [k, `\${{${s.name}.${k}}}`])),
        notes: [`Netlify Scheduled Function \`${sc.name}\`. On a new host, call its handler from a small script on the same schedule.`],
        fromTemplate: false,
      });
    }
    result.environments.push({ id: env, name: env, sharedVariables, buckets: [], services });
  }
  return result;
}

// ---------------------------------------------------------------- Terraform
// netlify/netlify provider. It manages the settings of a site that already exists; it cannot create
// a site. Build settings, domain settings and one netlify_environment_variable per key.
export function terraform(inv) {
  const R = [];
  const p = inv.project;
  const d = inv.platformData || {};
  const b = d.build || {};
  const notes = ['The Netlify provider cannot create sites, only manage settings of existing ones. This Terraform adopts the settings of the existing site; a new site has to be created first (UI, CLI or API) and its id put into site_id.'];
  R.push({
    type: 'netlify_site_build_settings', name: p.name, importId: p.id,
    comment: `Site ${p.name} in team ${p.workspace || 'n/a'}`,
    body: {
      site_id: p.id,
      build_command: b.command ?? '',
      publish_directory: b.publish ?? '',
      production_branch: b.branch || 'main',
      base_directory: b.base || undefined,
      package_directory: b.packageDir || undefined,
      functions_directory: b.functionsDir || undefined,
      functions_region: b.functionsRegion || undefined,
      build_image: b.buildImage || undefined,
      stop_builds: b.stopBuilds ?? undefined,
      pretty_urls: b.prettyUrls ?? undefined,
      prevent_non_git_prod_deploys: b.preventNonGitProdDeploys ?? undefined,
    },
  });
  if (!b.branch) notes.push('Production branch not found, set to "main"; check it.');
  const dm = d.domains || {};
  if (dm.custom || dm.aliases?.length || dm.branchDeploy || dm.deployPreview) {
    R.push({
      type: 'netlify_site_domain_settings', name: p.name, importId: p.id, comment: 'DNS stays wherever it is hosted today.',
      body: { site_id: p.id, custom_domain: dm.custom || undefined, domain_aliases: dm.aliases?.length ? dm.aliases : undefined,
        branch_deploy_custom_domain: dm.branchDeploy || undefined, deploy_preview_custom_domain: dm.deployPreview || undefined },
    });
  }
  let secrets = 0;
  const managed = [];
  for (const v of d.envVars || []) {
    if (v.managedBy) { managed.push(v.key); continue; }
    const name = tfName(v.key);
    const vals = v.values.map((x) => {
      const n = tfName(`${v.key}_${x.context}${x.contextParameter ? '_' + x.contextParameter : ''}`);
      const hidden = x.value === HIDDEN;
      const value = v.isSecret || hidden || !plainSafe(v.key, x.value) ? secret(n, hidden ? '' : x.value) : x.value;
      return { context: x.context, context_parameter: x.contextParameter || undefined, value };
    });
    if (v.isSecret) secrets++;
    R.push({
      type: 'netlify_environment_variable', name, importId: `${d.accountId}:${p.id}:${v.key}`,
      comment: v.isSecret ? 'Secret variable: Netlify does not return its values; fill them in terraform.tfvars.' : undefined,
      body: {
        team_id: d.accountId, site_id: p.id, key: v.key,
        scopes: v.scopes.length && v.scopes.length < 4 ? v.scopes : undefined,
        [v.isSecret ? 'secret_values' : 'values']: vals,
      },
    });
  }
  if (secrets) notes.push(`${secrets} secret variable${secrets === 1 ? '' : 's'}: values are not readable through the API, so terraform.tfvars needs them from you. Until then terraform plan shows a change for them.`);
  if (managed.length) notes.push(`Variables set by Netlify DB are left out (${managed.join(', ')}).`);
  notes.push('Team-level variables, forms, functions, Netlify DB, redirects and headers (netlify.toml) are not part of this Terraform.');
  return {
    provider: { name: 'netlify', source: 'netlify/netlify', version: '~> 0.4', tokenEnv: 'NETLIFY_API_TOKEN', config: {} },
    resources: R,
    notes,
  };
}

export default {
  platform: 'netlify', title: 'Netlify', tool: 'netlify-export', version: VERSION, projectNoun: 'site', composeEnvironments: ['production'],
  auth: 'NETLIFY_AUTH_TOKEN (app.netlify.com/user/applications#personal-access-tokens) or `netlify login`.',
  listProjects: listSites, inventory, terraform,
};
