// End-to-end: CLI against the fake API. Asserts secrets never leak without --show-values, and that
// secret variables and credential fields of the site object never appear at all.
import { start } from './fake-api.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const srv = await start();
const env = { ...process.env, NETLIFY_API_URL: `http://127.0.0.1:${srv.address().port}/api/v1`, NETLIFY_AUTH_TOKEN: 'test-token', HOME: '/nonexistent' };
const run = async (...a) => (await promisify(execFile)('node', ['cli.mjs', ...a], { env, encoding: 'utf8' })).stdout;
const out = new URL('./out/', import.meta.url).pathname;
const readAll = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && !f.parentPath.includes('.terraform') && !f.name.startsWith('.terraform'))
  .map((f) => [join(f.parentPath, f.name), readFileSync(join(f.parentPath, f.name), 'utf8')]);
// Never in any output, with or without --show-values: secret variables and credentials in the site object.
const NEVER = /FAKE0netlify0secret|FAKE0dev0secret|FAKE0site0password|FAKE0hook|FAKE0old0env|FAKE0skew|FAKE0db0password/;
rmSync(out, { recursive: true, force: true });
try {
  const sites = await run('projects');
  assert.match(sites, /12345667-0000-0000-0000-abcdef012345\s+shop-front\s+\(acme\)/);
  assert.match(sites, /acme-blog/);
  await run('export', 'shop-front', '--out', out);
  for (const [f, c] of readAll(out)) {
    assert.ok(!c.includes('FAKE0secret0value0for0tests'), `secret leaked into ${f}`);
    assert.ok(!c.includes('hunter2'), `short password under a plain name leaked into ${f}`);
    assert.ok(!NEVER.test(c), `secret or credential leaked into ${f}: ${c.match(NEVER)}`);
  }
  const md = readFileSync(out + 'inventory.md', 'utf8');
  const compose = readFileSync(out + 'docker-compose.production.yml', 'utf8');
  assert.match(md, /Workspace: acme/);
  assert.match(md, /\| shop-front \| App built from Git, nf_team_dev \| acme\/shop-front\/web \| READY \|/);
  assert.match(md, /PostgreSQL database \(managed by Netlify\)/);
  assert.match(md, /`NODE_VERSION` \| `20`/);
  assert.match(md, /`LOG_LEVEL` \| `info`/);
  assert.match(md, /DNS to change: www\.acme\.shop, acme\.shop/);
  assert.match(md, /Functions: checkout, nightly-digest/);
  assert.match(md, /Netlify Forms: contact \(12 submissions\)/);
  assert.match(md, /Schedule: `0 3 \* \* \*`/);
  assert.match(md, /`API_BASE` has its own value for branch `staging`/);
  assert.match(md, /`SESSION_SECRET` is only available to: functions, runtime/);
  assert.match(md, /Shared variables[\s\S]*SENTRY_ORG/);
  assert.match(compose, /image: postgres\n/);
  assert.match(compose, /NETLIFY_DATABASE_URL: postgresql:\/\/\$\{POSTGRES_USER\}:\$\{POSTGRES_PASSWORD\}@netlify-db:5432\/\$\{POSTGRES_DB\}/);
  assert.match(compose, /command: npx next start/);
  assert.match(compose, /restart: "no"/);
  const dotenv = readFileSync(out + '.env.example.production', 'utf8');
  for (const k of ['STRIPE_SECRET_KEY', 'SESSION_SECRET', 'ADMIN', 'POSTGRES_PASSWORD']) assert.match(dotenv, new RegExp('^' + k + '=$', 'm'));
  assert.match(readFileSync(out + 'inventory.md', 'utf8'), /## Environment: deploy-preview/);
  assert.match(readFileSync(out + 'inventory.json', 'utf8'), /"LOG_LEVEL": "debug"/);

  // --show-values: ordinary values appear, secret variables still never do
  await run('export', 'shop-front', '--out', out + 'withvalues', '--show-values');
  const jv = readFileSync(out + 'withvalues/inventory.json', 'utf8');
  assert.ok(jv.includes('FAKE0secret0value0for0tests') && jv.includes('hunter2'), '--show-values should include values');
  assert.ok(readFileSync(out + 'withvalues/terraform/terraform.tfvars', 'utf8').includes('FAKE0secret0value0for0tests'));
  for (const [f, c] of readAll(out + 'withvalues')) assert.ok(!NEVER.test(c), `secret leaked into ${f} with --show-values: ${c.match(NEVER)}`);

  // Terraform
  const tfDir = out + 'terraform/';
  const tf = ['versions.tf', 'main.tf', 'imports.tf', 'variables.tf'].map((f) => readFileSync(tfDir + f, 'utf8')).join('\n');
  assert.match(tf, /resource "netlify_site_build_settings" "shop_front"/);
  assert.match(tf, /build_command\s+= "npm run build"/);
  assert.match(tf, /publish_directory\s+= "\.next"/);
  assert.match(tf, /base_directory\s+= "web"/);
  assert.match(tf, /resource "netlify_site_domain_settings" "shop_front"/);
  assert.match(tf, /domain_aliases\s+= \["acme\.shop"\]/);
  assert.match(tf, /resource "netlify_environment_variable" "log_level"/);
  assert.match(tf, /secret_values = \[/);
  assert.match(tf, /value\s+= var\.stripe_secret_key_production/);
  assert.match(tf, /context_parameter = "staging"/);
  assert.ok(!/key\s+= "NETLIFY_DATABASE_URL"/.test(tf), 'Netlify DB variables stay out of Terraform');
  assert.match(tf, /to = netlify_site_build_settings\.shop_front\n  id = "12345667-0000-0000-0000-abcdef012345"/);
  assert.match(tf, /id = "6600abcdef1234567890abcd:12345667-0000-0000-0000-abcdef012345:LOG_LEVEL"/);
  assert.match(readFileSync(tfDir + 'NOTES.md', 'utf8'), /cannot create sites/);
  let tfBin = true;
  try { await promisify(execFile)('terraform', ['version']); } catch { tfBin = false; }
  if (tfBin && !process.env.SKIP_TF_VALIDATE) {
    await promisify(execFile)('terraform', ['init', '-backend=false', '-input=false'], { cwd: tfDir });
    const v = await promisify(execFile)('terraform', ['validate', '-json'], { cwd: tfDir });
    assert.equal(JSON.parse(v.stdout).valid, true, v.stdout);
    console.log('terraform validate: ok');
  } else console.log('terraform validate: skipped (terraform not installed)');

  // A static site, looked up by id
  await run('export', 'aaaaaaaa-0000-0000-0000-000000000002', '--out', out + 'blog', '--env', 'production');
  const bmd = readFileSync(out + 'blog/inventory.md', 'utf8');
  assert.match(bmd, /\| acme-blog \| Static site \| acme\/blog \|/);
  assert.match(bmd, /Publish directory: `public`/);
  console.log('all checks passed');
} finally {
  srv.close();
}
