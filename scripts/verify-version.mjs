import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function parseVerifyVersionArgs(argv) {
  let tag;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tag') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error('--tag requires a value (e.g. --tag v0.1.0)');
      }
      tag = next;
      i++;
    } else if (arg.startsWith('--tag=')) {
      tag = arg.slice('--tag='.length);
    } else {
      throw new Error(`Unexpected argument "${arg}". Usage: verify-version.mjs [--tag vX.Y.Z]`);
    }
  }
  return { tag };
}

export function verifyVersion({ packageVersion, cliVersion, tag }) {
  if (!packageVersion || typeof packageVersion !== 'string') {
    throw new Error('Missing or empty package.json version.');
  }
  if (!cliVersion || typeof cliVersion !== 'string') {
    throw new Error('Missing or empty CLI VERSION export in dist/index.js.');
  }
  if (packageVersion !== cliVersion) {
    throw new Error(
      `Version mismatch: package.json has "${packageVersion}" but dist/index.js exports VERSION "${cliVersion}".`,
    );
  }
  if (tag !== undefined) {
    const expectedTag = `v${packageVersion}`;
    if (tag !== expectedTag) {
      throw new Error(
        `Release tag mismatch: expected "${expectedTag}" for package.json version "${packageVersion}", got "${tag}".`,
      );
    }
  }
}

async function main() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  const pkgPath = path.join(repoRoot, 'package.json');
  const distIndexPath = path.join(repoRoot, 'dist', 'index.js');

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (!fs.existsSync(distIndexPath)) {
    throw new Error('dist/index.js not found; run npm run build first.');
  }

  const distMod = await import(pathToFileURL(distIndexPath).href);
  const { tag } = parseVerifyVersionArgs(process.argv.slice(2));

  verifyVersion({
    packageVersion: pkg.version,
    cliVersion: distMod.VERSION,
    tag,
  });

  const tagMsg = tag ? ` (matches tag ${tag})` : '';
  console.log(`Version verified: ${pkg.version}${tagMsg}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`Version verification failed: ${err.message}`);
    process.exit(1);
  });
}
