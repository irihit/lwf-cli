import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REQUIRED_FILES = ['package.json', 'dist/index.js', 'dist/index.d.ts', 'dist/bin/lwf.js'];

const FORBIDDEN_PATTERNS = [/\.test\./, /^src\//, /^scripts\//, /^\.lwf\//, /^\.env(\.|$)/];

export function validatePackFileList(paths) {
  const pathSet = new Set(paths);
  const missing = REQUIRED_FILES.filter((req) => !pathSet.has(req));
  if (missing.length > 0) {
    throw new Error(`Tarball is missing required files: ${missing.join(', ')}`);
  }

  const forbidden = paths.filter((entry) => FORBIDDEN_PATTERNS.some((re) => re.test(entry)));
  if (forbidden.length > 0) {
    throw new Error(`Tarball contains forbidden files: ${forbidden.join(', ')}`);
  }
}

function runCommand(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function parsePackJsonOutput(rawJson, packageName) {
  const parsed = JSON.parse(rawJson);
  let candidate;

  if (Array.isArray(parsed)) {
    candidate = parsed[0];
  } else if (parsed && typeof parsed === 'object') {
    if (typeof parsed.filename === 'string' && Array.isArray(parsed.files)) {
      candidate = parsed;
    } else if (packageName && parsed[packageName] && typeof parsed[packageName] === 'object') {
      candidate = parsed[packageName];
    } else {
      const values = Object.values(parsed);
      candidate = values.find(
        (v) =>
          v && typeof v === 'object' && typeof v.filename === 'string' && Array.isArray(v.files),
      );
    }
  }

  if (!candidate || typeof candidate.filename !== 'string' || !Array.isArray(candidate.files)) {
    throw new Error('Unexpected npm pack --json output.');
  }

  return candidate;
}

function main() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lwf-pack-verify-'));

  try {
    const packStdout = runCommand(
      'npm',
      ['pack', '--json', '--pack-destination', tmpDir],
      repoRoot,
    );
    const packInfo = parsePackJsonOutput(packStdout, pkg.name);

    const packedPaths = packInfo.files.map((entry) => entry.path);
    validatePackFileList(packedPaths);

    const tarballPath = path.join(tmpDir, packInfo.filename);
    const consumerDir = path.join(tmpDir, 'consumer');
    fs.mkdirSync(consumerDir, { recursive: true });
    fs.writeFileSync(
      path.join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'lwf-smoke-consumer', private: true, type: 'module' }, null, 2),
    );

    runCommand('npm', ['install', '--no-audit', '--no-fund', tarballPath], consumerDir);

    const binName = process.platform === 'win32' ? 'lwf.cmd' : 'lwf';
    const binPath = path.join(consumerDir, 'node_modules', '.bin', binName);

    const versionOut = runCommand(binPath, ['--version'], consumerDir).trim();
    if (versionOut !== pkg.version) {
      throw new Error(
        `Installed CLI --version mismatch: expected "${pkg.version}", got "${versionOut}".`,
      );
    }

    const helpOut = runCommand(binPath, ['--help'], consumerDir);
    if (!helpOut.includes('lwf') || !helpOut.includes('apply')) {
      throw new Error(`Installed CLI --help output missing expected usage text:\n${helpOut}`);
    }

    const importCheck = `
      import * as lwf from 'lwf-cli';
      if (typeof lwf.Deployer !== 'function') throw new Error('Missing Deployer export');
      if (typeof lwf.loadConfig !== 'function') throw new Error('Missing loadConfig export');
      if (typeof lwf.createCli !== 'function') throw new Error('Missing createCli export');
      if (lwf.VERSION !== ${JSON.stringify(pkg.version)}) {
        throw new Error(\`Unexpected VERSION export: \${lwf.VERSION}\`);
      }
    `;
    runCommand(process.execPath, ['--input-type=module', '-e', importCheck], consumerDir);

    console.log(
      `Package smoke test passed: ${packInfo.filename} (${packedPaths.length} files, CLI + ESM exports verified)`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    console.error(`Package verification failed: ${err.message}`);
    process.exit(1);
  }
}
