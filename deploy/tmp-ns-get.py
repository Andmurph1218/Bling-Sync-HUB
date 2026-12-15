import os
import sys

import paramiko

PHASE = sys.argv[1]
LISTINGS = sys.argv[2]
SCRIPT = r'''(async () => {
  const { nuvemshopFetch } = require('./dist/connectors/nuvemshop/nuvemshop-http.js');
  const { resolveNuvemshopStoreId } = require('./dist/connectors/nuvemshop/nuvemshop-listing.js');
  const { OAuthTokenManager } = require('./dist/connectors/oauth-token-manager.js');
  const storeId = await resolveNuvemshopStoreId();
  const tok = await new OAuthTokenManager().getToken('nuvemshop');
  const headers = { Authentication: `bearer ${tok.accessToken}`, 'User-Agent': 'JH Sync Hub (catalogo@jhshopping.com.br)', Accept: 'application/json' };
  for (const id of process.env.LISTINGS.split(',')) {
    const r = await nuvemshopFetch(`https://api.nuvemshop.com.br/2025-03/${storeId}/products/${id}`, { headers });
    const p = await r.json();
    console.log(JSON.stringify({ fase: process.env.PHASE, listing: id, http: r.status, updated_at: p.updated_at,
      seo_title: p.seo_title, seo_description: p.seo_description, tags: p.tags, handle: p.handle }));
  }
  process.exit(0);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
'''

client = paramiko.SSHClient()
client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
client.connect('201.79.39.118', username='root', password=os.environ['HUB_SSH_PW'], timeout=20)
sftp = client.open_sftp()
with sftp.open('/opt/bling-sync-hub/apps/api/nsget.cjs', 'w') as handle:
    handle.write(SCRIPT)
sftp.close()
_, out, err = client.exec_command(
    'cd /opt/bling-sync-hub/apps/api && set -a && . ../../.env && set +a && '
    f'PHASE={PHASE} LISTINGS={LISTINGS} NODE_PATH=/opt/bling-sync-hub/node_modules '
    '/opt/node-v22.24.0/bin/node nsget.cjs 2>/dev/null; rm -f nsget.cjs'
)
sys.stdout.reconfigure(encoding='utf-8')
print(out.read().decode(), err.read().decode()[:500])
client.close()
