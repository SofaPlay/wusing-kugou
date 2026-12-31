'use strict';
const { createAdapter } = require('./adapter.cjs');
const { createProvider } = require('./provider.cjs');
const { startUpstream } = require('./upstream.cjs');
const { readFileSync } = require('node:fs');

const source = require('../package.json').name;
const port = Number(process.env.PORT || (source === 'wusing-qqmusic' ? 8781 : 8782));
const host = process.env.HOST || '127.0.0.1';

async function main() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须在 1 到 65535 之间');
  const qaPackage = process.env.QA_PLUGIN_FILE && { path: `/plugins/${source}.ktvsp`, bytes: readFileSync(process.env.QA_PLUGIN_FILE) };
  const upstream = await startUpstream();
  const adapter = createAdapter(createProvider(upstream.call, upstream.createGuest, upstream.publicAudioInfo), { qaPackage, publicBaseUrl: process.env.PUBLIC_BASE_URL,
    developmentAddress: host === '127.0.0.1' ? `http://${host}:${port}` : undefined });
  adapter.on('error', error => { upstream.close?.(); console.error(error.message); process.exitCode = 1; });
  adapter.listen(port, host, () => console.log(`${source} adapter http://${host}:${port}`));
  function shutdown() {
    adapter.closeAllConnections();
    adapter.close(() => upstream.close?.());
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
