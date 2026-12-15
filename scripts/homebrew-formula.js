// Prints the Homebrew formula for a packed release. Usage: node scripts/homebrew-formula.js usehandoff-agentenv-<version>.tgz
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const tarball = process.argv[2] ?? '';
const version = /^usehandoff-agentenv-(\d+\.\d+\.\d+)\.tgz$/.exec(path.basename(tarball))?.[1];
if (!version) {
  console.error('usage: node scripts/homebrew-formula.js usehandoff-agentenv-<version>.tgz (the file npm pack makes)');
  process.exit(2);
}
const sha256 = createHash('sha256').update(readFileSync(tarball)).digest('hex');
const template = readFileSync(new URL('../packaging/homebrew/agentenv.rb', import.meta.url), 'utf8');
process.stdout.write(
  template
    .slice(template.indexOf('class Agentenv'))
    .replace('agentenv-VERSION.tgz', `agentenv-${version}.tgz`)
    .replace('sha256 "SHA256"', `sha256 "${sha256}"`),
);
