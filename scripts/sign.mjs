// Usage: node sign.mjs <type> <sourcePath> <owner/repo>   (private key PEM on stdin)
// Writes updates/<type>.json: sha256 + Ed25519 signature of <sourcePath>, served from <owner/repo> main.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
const [type, sourcePath, repo] = process.argv.slice(2);
if (!type || !sourcePath || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error('usage: sign.mjs <type> <sourcePath> <owner/repo>');
const source = readFileSync(sourcePath, 'utf8');
const version = /^const VERSION = '([^']+)';/m.exec(source)?.[1];
if (!version) throw new Error('no VERSION constant');
const key = createPrivateKey(readFileSync(0, 'utf8'));
const manifest = {
  schemaVersion: 1, type, version,
  sourceUrl: `https://raw.githubusercontent.com/${repo}/main/${sourcePath}`,
  sha256: createHash('sha256').update(source).digest('hex'),
  signature: sign(null, Buffer.from(source), key).toString('base64'),
};
mkdirSync('updates', { recursive: true });
writeFileSync(`updates/${type}.json`, JSON.stringify(manifest, null, 2) + '\n');
console.log(`${type} ${version} signed`);
