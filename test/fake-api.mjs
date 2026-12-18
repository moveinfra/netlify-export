// Fake Netlify API with a typical site (Next.js from GitHub with functions, a scheduled function,
// a form, custom domains, Netlify DB), for tests. Shapes follow open-api.netlify.com (swagger 2.0).
// The site object carries credential fields (password, hook token, old build_settings.env) on
// purpose: the exporter must never copy them.
import { createServer } from 'node:http';

const ACCOUNT = '6600abcdef1234567890abcd';
const site = {
  id: '12345667-0000-0000-0000-abcdef012345', name: 'shop-front', state: 'current', plan: 'nf_team_dev',
  custom_domain: 'www.acme.shop', domain_aliases: ['acme.shop'], branch_deploy_custom_domain: 'branches.acme.shop', deploy_preview_custom_domain: null,
  password: 'FAKE0site0password0never0shown', deploy_hook: 'https://api.netlify.com/hooks/FAKE0hook0never0shown',
  default_hooks_data: { access_token: 'FAKE0hook0token0never0shown' },
  url: 'https://www.acme.shop', ssl_url: 'https://www.acme.shop', admin_url: 'https://app.netlify.com/sites/shop-front',
  created_at: '2025-03-01T00:00:00.000Z', updated_at: '2026-12-10T10:00:00.000Z',
  account_id: ACCOUNT, account_name: 'Acme', account_slug: 'acme', ssl: true, force_ssl: true, managed_dns: false,
  build_image: 'noble', functions_region: 'eu-central-1', prevent_non_git_prod_deploys: false,
  processing_settings: { html: { pretty_urls: true } },
  build_settings: { id: 1, provider: 'github', repo_path: 'acme/shop-front', repo_branch: 'main', repo_url: 'https://github.com/acme/shop-front', base: 'web', dir: '.next', functions_dir: 'netlify/functions', cmd: 'npm run build', allowed_branches: ['main'], stop_builds: false,
    env: { OLD_STYLE_SECRET: 'FAKE0old0env0never0shown' } },
  published_deploy: { id: 'd1', site_id: '12345667-0000-0000-0000-abcdef012345', state: 'ready', branch: 'main', commit_ref: 'a1b2c3d4e5f6', context: 'production', framework: 'next',
    created_at: '2026-12-10T09:58:00.000Z', published_at: '2026-12-10T10:00:00.000Z', skew_protection_token: 'FAKE0skew0token0never0shown',
    function_schedules: [{ name: 'nightly-digest', cron: '0 3 * * *' }], functions_region: 'eu-central-1' },
};
const blog = { id: 'aaaaaaaa-0000-0000-0000-000000000002', name: 'acme-blog', account_id: ACCOUNT, account_slug: 'acme', custom_domain: null, domain_aliases: [],
  build_settings: { provider: 'gitlab', repo_path: 'acme/blog', repo_branch: 'main', dir: 'public', cmd: 'hugo' }, published_deploy: { state: 'ready', framework: 'hugo' } };
const v = (key, values, o = {}) => ({ key, scopes: ['builds', 'functions', 'runtime', 'post-processing'], is_secret: false, updated_at: '2026-12-01T00:00:00Z',
  values: values.map(([context, value, context_parameter], i) => ({ id: `${key}-${i}`, context, value, ...(context_parameter ? { context_parameter } : {}) })), ...o });
const siteVars = [
  v('NODE_VERSION', [['all', '20']]),
  v('LOG_LEVEL', [['production', 'info'], ['deploy-preview', 'debug'], ['branch-deploy', 'debug'], ['dev', 'debug']]),
  v('ADMIN', [['all', 'hunter2']]),
  v('SESSION_SECRET', [['production', 'FAKE0secret0value0for0tests']], { scopes: ['functions', 'runtime'] }),
  v('STRIPE_SECRET_KEY', [['production', 'FAKE0netlify0secret0never0shown'], ['dev', 'sk_test_FAKE0dev0secret0never0shown']], { is_secret: true }),
  v('API_BASE', [['all', 'https://api.acme.shop'], ['branch', 'https://api-staging.acme.shop', 'staging']]),
  v('NETLIFY_DATABASE_URL', [['all', 'postgresql://neondb_owner:FAKE0db0password0never@ep-x.eu-central-1.aws.neon.tech/neondb']]),
];
const teamVars = [...siteVars.slice(0, 1), v('SENTRY_ORG', [['all', 'acme']])];
const fns = [{ id: 'fg1', provider: 'aws', branch: 'main', created_at: '2026-12-10T09:58:00Z', log_type: 'aws',
  functions: [{ n: '___netlify-server-handler', d: 'x', id: 'f1', a: ACCOUNT, c: '2026-12-10T09:58:00Z', r: 'nodejs22.x', s: 123 }, { n: 'checkout', d: 'y', id: 'f2' }, { n: 'nightly-digest', d: 'z', id: 'f3' }] }];
const forms = [{ id: 'form1', site_id: site.id, name: 'contact', paths: ['/contact'], submission_count: 12, fields: [{ name: 'email', type: 'email' }], created_at: '2025-04-01T00:00:00Z' }];

export function start(port = 0) {
  return new Promise((res) => {
    const srv = createServer((req, rsp) => {
      const u = new URL(req.url, 'http://x');
      const send = (code, body) => { rsp.writeHead(code, { 'content-type': 'application/json' }); rsp.end(JSON.stringify(body)); };
      if (req.method !== 'GET') return send(405, { code: 405, message: 'read-only test server' });
      if (!/^Bearer .+/.test(req.headers.authorization || '')) return send(401, { code: 401, message: 'Access Denied' });
      const p = u.pathname.replace(/^\/api\/v1/, '');
      if (/\/database$/.test(p)) return send(400, { code: 400, message: 'the connection string endpoint must never be called' });
      const sites = [site, blog];
      let m;
      if (p === '/sites') {
        let list = sites;
        if (u.searchParams.get('name')) list = list.filter((s) => s.name.includes(u.searchParams.get('name')));
        const page = Number(u.searchParams.get('page') || 1);
        const per = Number(u.searchParams.get('per_page') || 100);
        return send(200, list.slice((page - 1) * per, page * per));
      }
      if ((m = p.match(/^\/sites\/([^/]+)$/))) { const s = sites.find((x) => x.id === m[1] || `${x.name}.netlify.app` === m[1]); return s ? send(200, s) : send(404, { code: 404, message: 'Not Found' }); }
      if ((m = p.match(/^\/accounts\/([^/]+)\/env$/))) {
        if (m[1] !== ACCOUNT) return send(404, { code: 404, message: 'Not Found' });
        const sid = u.searchParams.get('site_id');
        return send(200, sid ? (sid === site.id ? siteVars : []) : teamVars);
      }
      if ((m = p.match(/^\/sites\/([^/]+)\/functions$/))) return send(200, m[1] === site.id ? fns : []);
      if ((m = p.match(/^\/sites\/([^/]+)\/forms$/))) return send(200, m[1] === site.id ? forms : []);
      send(404, { code: 404, message: `no route ${p}` });
    }).listen(port, () => res(srv));
  });
}
