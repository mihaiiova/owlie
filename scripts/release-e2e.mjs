#!/usr/bin/env node
// Release E2E gate: validates a packed `owlie` tarball (or a local bin) against
// the controlled corpus, a known YouTube video, and DeepSeek. This is the
// integration glue; the default test suite covers the pure seams it uses.
//
//   node scripts/release-e2e.mjs --tarball owlie-0.1.0.tgz \
//     --expected-version 0.1.0 --commit <sha> --out report.json
//
// Local development (against the built bin):
//   node scripts/release-e2e.mjs --bin apps/cli/dist/bin.js --expected-version 0.1.0
//
// Required environment: OWLIE_E2E_ARTICLE_URL, OWLIE_E2E_RSS_URL,
// OWLIE_E2E_YOUTUBE_URL, DEEPSEEK_API_KEY. Optional: OWLIE_E2E_PROXY_URL.
//
// `--only TEXT` runs just the scenarios whose name contains TEXT (local runs,
// e.g. `--only real-world`).

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawn as spawnAsync, spawnSync } from 'node:child_process';
import { clearTimeout, setTimeout as setTimeoutFn } from 'node:timers';
import { fileURLToPath } from 'node:url';

import { validateCandidate } from './release-e2e/candidate.mjs';
import { corpusPaths, validateCorpus } from './release-e2e/corpus.mjs';
import { buildCatalogScenarios, validateCatalog } from './release-e2e/real-world.mjs';
import { resolveReleaseConfig } from './release-e2e/config.mjs';
import { buildScenarios, executeScenario } from './release-e2e/scenarios.mjs';
import {
  buildCandidateManifest,
  buildReport,
  buildSummary,
  gatedResult,
} from './release-e2e/report.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cliPkg = JSON.parse(readFileSync(join(root, 'apps/cli/package.json'), 'utf8'));

function parseArgs(argv) {
  const out = {
    tarball: null,
    bin: null,
    expectedVersion: null,
    commitSha: null,
    out: null,
    only: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--tarball') out.tarball = next;
    else if (arg === '--bin') out.bin = next;
    else if (arg === '--expected-version') out.expectedVersion = next;
    else if (arg === '--commit') out.commitSha = next;
    else if (arg === '--out') out.out = next;
    else if (arg === '--only') out.only = next;
  }
  return out;
}

function fail(message) {
  process.stderr.write(`release-e2e: ${message}\n`);
  process.exit(1);
}

function tarballVersion(tarball) {
  const match = /-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/.exec(basename(tarball));
  return match ? match[1] : null;
}

function installTarball(tarball) {
  const dir = mkdtempSync(join(tmpdir(), 'owlie-e2e-install-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'e2e', private: true }));
  const res = spawnSync('npm', ['install', '--no-audit', '--no-fund', tarball], {
    cwd: dir,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    fail(`npm install of tarball failed: ${res.stderr ?? res.stdout ?? ''}`);
  }
  return { dir, bin: join(dir, 'node_modules', '.bin', 'owlie') };
}

/** A corpus file's content; a missing file reads as empty so validation reports it. */
function readCorpusFile(path) {
  try {
    return readFileSync(path, 'latin1');
  } catch {
    return '';
  }
}

async function fetchJson(url) {
  const { fetch, AbortSignal } = globalThis;
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response.json();
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

async function run(args) {
  const { tarball, bin, expectedVersion, commitSha, out, only } = args;
  const tarballPath = tarball ? resolve(tarball) : null;

  // 1. Resolve the candidate and validate the version before any live work.
  const packageVersion = tarballPath ? tarballVersion(tarballPath) : cliPkg.version;
  if (!packageVersion) fail(`could not derive a version from tarball "${basename(tarballPath)}"`);
  const versionCheck = validateCandidate({
    expectedVersion: expectedVersion ?? process.env.OWLIE_E2E_EXPECTED_VERSION ?? '',
    packageVersion,
  });
  if (!versionCheck.ok) fail(versionCheck.errors.join('; '));

  // 2. Validate the controlled corpus and read its markers/defaults.
  const corpusDir = join(root, 'e2e/corpus');
  const corpusManifest = JSON.parse(readFileSync(join(corpusDir, 'manifest.json'), 'utf8'));
  const corpusFiles = Object.fromEntries(
    corpusPaths(corpusManifest).map((path) => [path, readCorpusFile(join(corpusDir, path))]),
  );
  const corpusCheck = validateCorpus({
    manifestJson: readFileSync(join(corpusDir, 'manifest.json'), 'utf8'),
    articleHtml: readFileSync(join(corpusDir, 'article.html'), 'utf8'),
    feedXml: readFileSync(join(corpusDir, 'feed.xml'), 'utf8'),
    files: corpusFiles,
  });
  if (!corpusCheck.ok) fail(`controlled corpus is invalid: ${corpusCheck.errors.join('; ')}`);
  const corpusUrl = (path) => `${corpusManifest.baseUrl}/${path}`;

  // 2b. Validate the real-world URL catalog.
  const catalog = validateCatalog(readFileSync(join(root, 'e2e/real-world/catalog.json'), 'utf8'));
  if (!catalog.ok) fail(`real-world catalog is invalid: ${catalog.errors.join('; ')}`);

  // 3. Resolve live configuration, defaulting source URLs from the manifest.
  const mergedEnv = { ...process.env };
  mergedEnv.OWLIE_E2E_ARTICLE_URL ??= `${corpusManifest.baseUrl}/${corpusManifest.article.path}`;
  mergedEnv.OWLIE_E2E_RSS_URL ??= `${corpusManifest.baseUrl}/${corpusManifest.feed.path}`;
  mergedEnv.OWLIE_E2E_YOUTUBE_URL ??= 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
  const configResult = resolveReleaseConfig(mergedEnv);
  if (!configResult.ok) fail(configResult.errors.join('\n'));
  const config = configResult.config;
  const secrets = [config.apiKey, config.proxyUrl].filter(Boolean);

  // 4. Prepare isolated HOME/XDG and working directories.
  const base = mkdtempSync(join(tmpdir(), 'owlie-e2e-'));
  const homeDir = join(base, 'home');
  const configHome = join(base, 'xdg');
  const proxyConfigHome = join(base, 'xdg-proxy');
  const workDir = join(base, 'work');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(join(configHome, 'owlie'), { recursive: true });
  mkdirSync(join(proxyConfigHome, 'owlie'), { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const inputFile = join(workDir, 'input.txt');
  writeFileSync(inputFile, 'The sky is blue.\n', 'utf8');
  if (config.proxyUrl) {
    writeFileSync(
      join(proxyConfigHome, 'owlie', 'config.json'),
      JSON.stringify({ proxy: { type: 'generic', url: config.proxyUrl } }),
      'utf8',
    );
  }
  process.env.HOME = homeDir;
  process.env.XDG_CONFIG_HOME = configHome;

  // 5. Install the tarball (or use the provided bin) and define the spawn seam.
  let install;
  let binPath;
  if (tarballPath) {
    install = installTarball(tarballPath);
    binPath = install.bin;
  } else if (bin) {
    binPath = join(root, bin);
  } else {
    rmSync(base, { recursive: true, force: true });
    fail('provide --tarball or --bin');
  }

  const spawn = ({ args: spawnArgs, env = {}, input, timeoutMs }) => {
    const trace = spawnArgs[0] === 'extract' && spawnArgs[1] === config.youtubeUrl;
    const preload = trace ? ['--import', join(root, 'scripts/release-e2e/youtube-trace.mjs')] : [];
    const res = spawnSync(process.execPath, [...preload, binPath, ...spawnArgs], {
      encoding: 'utf8',
      input,
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...env },
    });
    let stderr = res.stderr ?? '';
    if (trace) {
      const route = env.XDG_CONFIG_HOME === proxyConfigHome ? 'proxy' : 'direct';
      stderr = stderr.replace(/^youtube-trace [a-z-]+ (?:http=\d+|error=[\w]+)\r?\n/gm, (line) => {
        process.stderr.write(`[release YouTube ${route}] ${line}`);
        return '';
      });
    }
    return {
      status: res.status ?? null,
      stdout: res.stdout ?? '',
      stderr,
      signal: res.signal ?? null,
      error: res.error
        ? { code: res.error.code ?? null, message: res.error.message ?? String(res.error) }
        : null,
    };
  };

  // Commands whose CLI contract distinguishes a TTY stdin from a pipe
  // (interactive `setup`, and `process` with a file or `--each`) must run on a
  // pseudo-terminal. Drive them through `script` with paced input writes
  // (Linux; macOS uses positional args).
  const spawnTty = async ({ args: spawnArgs, env = {}, input, timeoutMs = 30_000 }) => {
    const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
    const command = [process.execPath, binPath, ...spawnArgs].map(shellQuote).join(' ');
    const scriptArgs =
      process.platform === 'darwin'
        ? ['-q', '/dev/null', process.execPath, binPath, ...spawnArgs]
        : ['-qec', command, '/dev/null'];
    const child = spawnAsync('script', scriptArgs, {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => (stdout += chunk));
    child.stderr?.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeoutFn(() => child.kill('SIGTERM'), timeoutMs);
    // Attach the close/error listeners immediately: `script` can exit before
    // the paced writes below finish, and a late listener would never resolve.
    const closed = new Promise((res) => {
      child.on('close', (code, signal) => res({ code, signal }));
      child.on('error', (error) => res({ code: null, signal: null, error }));
    });
    const write = (text) =>
      new Promise((res, rej) => child.stdin.write(text, (err) => (err ? rej(err) : res())));
    const sleep = (ms) => new Promise((res) => setTimeoutFn(res, ms));
    try {
      for (const line of input ?? []) {
        await sleep(400);
        await write(line);
      }
      await sleep(400);
      child.stdin.end();
    } catch {
      // stdin closed early; the child exited before we finished writing.
    }
    const { code, signal, error } = await closed;
    clearTimeout(timer);
    return {
      status: signal ? null : code,
      stdout,
      stderr,
      signal: signal ?? null,
      error: error ? { code: error.code ?? null, message: error.message ?? String(error) } : null,
    };
  };

  // 6. Run every scenario and build the sanitized report.
  const ctx = {
    articleUrl: config.articleUrl,
    feedUrl: config.feedUrl,
    youtubeUrl: config.youtubeUrl,
    apiKey: config.apiKey,
    proxyUrl: config.proxyUrl,
    configHome,
    proxyConfigHome,
    inputFile,
    corpus: { marker: corpusManifest.article.marker, entryCount: corpusManifest.feed.entryCount },
    corpusPages: {
      customElements: {
        url: corpusUrl(corpusManifest.customElementArticle.path),
        marker: corpusManifest.customElementArticle.marker,
      },
      recovered: {
        url: corpusUrl(corpusManifest.recoveredArticle.path),
        marker: corpusManifest.recoveredArticle.marker,
      },
      shortArticle: {
        url: corpusUrl(corpusManifest.shortArticle.path),
        errorCode: corpusManifest.shortArticle.errorCode,
      },
      pdf: {
        url: corpusUrl(corpusManifest.pdf.path),
        marker: corpusManifest.pdf.marker,
        pageCount: corpusManifest.pdf.pageCount,
      },
      audio: { url: corpusUrl(corpusManifest.audio.path) },
    },
    localPdf: join(corpusDir, corpusManifest.pdf.path),
  };

  const sleep = (ms) => new Promise((res) => setTimeoutFn(res, ms));
  const scenarios = [
    ...buildScenarios(ctx, spawn, spawnTty),
    ...buildCatalogScenarios(catalog.entries, { spawn, fetchJson, sleep }),
  ].filter((scenario) => !only || scenario.name.includes(only));
  const results = [];
  for (const scenario of scenarios) {
    results.push(gatedResult(scenario, await executeScenario({ scenario, ctx, secrets })));
  }

  const candidate = {
    packageName: '@owlieio/owlie',
    version: packageVersion,
    commitSha: commitSha ?? 'local',
    tarball: tarballPath ? basename(tarballPath) : null,
    sha256: tarballPath ? sha256(tarballPath) : null,
  };
  const report = buildReport({ candidate, scenarios: results, secrets });
  const summary = buildSummary(report);
  process.stdout.write(`${summary}\n`);

  if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  if (tarball) {
    const manifest = buildCandidateManifest(candidate);
    if (!manifest.ok) fail(manifest.errors.join('; '));
    const manifestPath = out
      ? join(dirname(out), 'candidate-manifest.json')
      : 'candidate-manifest.json';
    writeFileSync(manifestPath, `${JSON.stringify(manifest.manifest, null, 2)}\n`, 'utf8');
  }

  // 7. Clean up and report the exit status.
  rmSync(base, { recursive: true, force: true });
  if (install) rmSync(install.dir, { recursive: true, force: true });
  const failed = results.some((r) => r.status === 'failed');
  process.exitCode = failed ? 1 : 0;
}

await run(parseArgs(process.argv.slice(2)));
