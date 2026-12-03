// Release E2E scenario definitions and orchestration. Scenario `run` closures
// spawn the installed bin; `assert` closures are pure. Orchestration
// (executeScenario) is injectable so the default suite tests it with canned
// results and no subprocess or network.

import { classifyFailure, MAX_ATTEMPTS, shouldRetry } from './classify.mjs';
import {
  assertContains,
  assertExitCode,
  assertMatch,
  assertNoSecrets,
  assertProtocolEnvelope,
  jsonAssert,
  parseJson,
  parseJsonLines,
} from './assertions.mjs';
import { buildCorpusScenarios } from './corpus-scenarios.mjs';
import { sanitize } from './redact.mjs';

const DIAGNOSTIC_LIMIT = 500;

/** Every adapter and resolver the release supports; capabilities must report them all. */
export const REQUIRED_ADAPTERS = [
  'youtube',
  'podcast',
  'rss',
  'article',
  'hackernews',
  'arxiv',
  'biorxiv',
  'pubmed',
];
export const REQUIRED_RESOLVERS = ['podcast-media', 'podcast-apple', 'podcast-page'];

/** Hacker News inputs: the live front page and an old item whose discussion no longer changes. */
export const HACKER_NEWS_FRONT_PAGE = 'https://news.ycombinator.com/';
export const HACKER_NEWS_ITEM = 'https://news.ycombinator.com/item?id=8863';

/** Extracts the YouTube `v` parameter from a watch URL. */
export function youtubeVideoId(url) {
  const match = /[?&]v=([^&#]+)/.exec(String(url));
  return match ? decodeURIComponent(match[1]) : undefined;
}

/** Converts a subprocess result and assertion errors into a classification input. */
export function toFailure(result, assertionErrors = []) {
  if (result.error) {
    return { kind: 'spawn', code: result.error.code, message: result.error.message };
  }
  if (result.signal) {
    return { kind: 'timeout', signal: result.signal };
  }
  if (result.status === 0) {
    return { kind: 'assertion', message: assertionErrors.join('; ') };
  }
  return {
    kind: 'exit',
    status: result.status,
    stderr: result.stderr,
    message: assertionErrors.join('; '),
  };
}

/** Renders bounded, shape-based diagnostics for a failed attempt. */
export function buildDiagnostics(result, assertionErrors = []) {
  const parts = [];
  if (assertionErrors.length > 0) parts.push(`assertions: ${assertionErrors.join('; ')}`);
  if (result.status !== null && result.status !== undefined && result.status !== 0) {
    parts.push(`exit ${result.status}`);
  }
  if (result.signal) parts.push(`signal ${result.signal}`);
  if (result.error) {
    parts.push(`spawn ${result.error.code ?? ''}: ${result.error.message ?? ''}`.trim());
  }
  const stderr = String(result.stderr ?? '').trim();
  if (stderr) parts.push(`stderr: ${stderr.slice(0, DIAGNOSTIC_LIMIT)}`);
  return parts.join(' | ');
}

/**
 * Runs one scenario with the retry/classification policy. `scenario.run` is
 * called with a boolean `useProxy` and returns a subprocess result; `scenario`
 * must also expose `assert` and `allowProxyFallback`, and may set
 * `expectedExitCode` (default 0) for scenarios whose success is another exit.
 */
export async function executeScenario({ scenario, ctx, secrets = [] }) {
  const started = Date.now();
  let attempts = 0;
  let useProxy = false;
  let lastDiagnostics = '';
  const attemptDiagnostics = [];
  const proxyConfigured = Boolean(ctx.proxyUrl);

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    attempts = attempt;
    const result = await scenario.run(useProxy);
    const assertion = scenario.assert(result, ctx);
    if (result.status === (scenario.expectedExitCode ?? 0) && assertion.ok) {
      return {
        name: scenario.name,
        status: 'passed',
        attempts,
        attemptDiagnostics,
        durationMs: Date.now() - started,
        diagnostics: '',
      };
    }

    const failure = toFailure(result, assertion.errors);
    const classification = classifyFailure(failure);
    lastDiagnostics = sanitize(buildDiagnostics(result, assertion.errors), { secrets });
    attemptDiagnostics.push({ attempt, classification, diagnostics: lastDiagnostics });
    const decision = shouldRetry({
      attempt,
      classification,
      proxyConfigured,
      allowProxyFallback: scenario.allowProxyFallback,
    });
    if (!decision.retry) {
      return {
        name: scenario.name,
        status: 'failed',
        attempts,
        attemptDiagnostics,
        durationMs: Date.now() - started,
        diagnostics: `${classification}: ${lastDiagnostics}`,
      };
    }
    useProxy = decision.useProxy;
  }

  return {
    name: scenario.name,
    status: 'failed',
    attempts,
    attemptDiagnostics,
    durationMs: Date.now() - started,
    diagnostics: lastDiagnostics,
  };
}

/**
 * Builds the release scenario inventory. `spawn` is the synchronous primitive
 * (`spawn({ args, env, input, timeoutMs })` → result); `spawnTty` runs a
 * command on a pseudo-terminal (`spawnTty({ args, env, input, timeoutMs })`),
 * required by commands whose CLI contract distinguishes a TTY stdin from a
 * pipe (interactive `setup`, and `process` with a file or `--each`).
 */
export function selectScenarios(scenarios, only) {
  if (!only) return scenarios;
  const selected = scenarios.filter((scenario) => scenario.name.includes(only));
  const prerequisites = new Set(selected.flatMap((scenario) => scenario.prerequisites ?? []));
  return scenarios.filter(
    (scenario) => selected.includes(scenario) || prerequisites.has(scenario.name),
  );
}

export function buildScenarios(ctx, spawn, spawnTty) {
  const {
    articleUrl,
    feedUrl,
    youtubeUrl,
    apiKey,
    proxyUrl,
    configHome,
    proxyConfigHome,
    inputFile,
    corpus,
  } = ctx;
  const secrets = [apiKey, proxyUrl].filter(Boolean);
  let youtubeText;

  const scenarios = [
    {
      name: 'help',
      allowProxyFallback: false,
      run: () => spawn({ args: ['--help'], env: {}, timeoutMs: 30_000 }),
      assert: (result) => {
        const errors = [];
        if (!assertExitCode(result, 0).ok) errors.push(assertExitCode(result, 0).error);
        if (!assertMatch(result.stdout, /extract|list|process|setup|doctor/i).ok)
          errors.push('help output missing functional commands');
        if (String(result.stderr) !== '') errors.push('help wrote to stderr');
        return { ok: errors.length === 0, errors };
      },
    },
    {
      name: 'version',
      allowProxyFallback: false,
      run: () => spawn({ args: ['--version'], env: {}, timeoutMs: 30_000 }),
      assert: (result) => {
        const errors = [];
        if (!assertExitCode(result, 0).ok) errors.push(assertExitCode(result, 0).error);
        if (!assertMatch(result.stdout, /^owlie \d+\.\d+\.\d+/).ok)
          errors.push('bad version output');
        if (String(result.stderr) !== '') errors.push('version wrote to stderr');
        return { ok: errors.length === 0, errors };
      },
    },
    {
      name: 'version --json',
      allowProxyFallback: false,
      run: () => spawn({ args: ['--version', '--json'], env: {}, timeoutMs: 30_000 }),
      assert: jsonAssert(parseJson, (version) => {
        if (!assertMatch(String(version), /^\d+\.\d+\.\d+$/).ok)
          return { ok: false, error: 'version --json result is not a scalar version' };
        return { ok: true };
      }),
    },
    {
      name: 'capabilities',
      allowProxyFallback: false,
      run: () => spawn({ args: ['capabilities', '--json'], env: {}, timeoutMs: 30_000 }),
      assert: jsonAssert(parseJson, (report) => {
        if (!assertMatch(String(report?.version), /^\d+\.\d+\.\d+$/).ok)
          return { ok: false, error: 'capabilities missing artifact version' };
        if (report?.protocolSchemaVersion !== 1)
          return { ok: false, error: 'capabilities missing protocolSchemaVersion' };
        if (report?.documentSchemaVersion !== 2)
          return { ok: false, error: 'capabilities missing documentSchemaVersion' };
        const missing = (list, wanted) =>
          wanted.filter((value) => !(Array.isArray(list) && list.includes(value)));
        const gaps = [
          ...missing(report?.adapters, REQUIRED_ADAPTERS).map((id) => `adapter ${id}`),
          ...missing(report?.providers, ['deepseek']).map((id) => `provider ${id}`),
          ...missing(report?.resolvers, REQUIRED_RESOLVERS).map((id) => `resolver ${id}`),
          ...missing(report?.documentFormats, ['html', 'pdf']).map((id) => `document format ${id}`),
        ];
        if (gaps.length > 0) return { ok: false, error: `capabilities missing ${gaps.join(', ')}` };
        return { ok: true };
      }),
    },
    {
      name: 'doctor',
      allowProxyFallback: false,
      run: () =>
        spawn({ args: ['doctor', '--json'], env: { DEEPSEEK_API_KEY: apiKey }, timeoutMs: 30_000 }),
      assert: (result) => {
        const errors = [];
        if (!assertExitCode(result, 0).ok) errors.push(assertExitCode(result, 0).error);
        const parsed = parseJson(result.stdout);
        if (!parsed.ok) errors.push(parsed.error);
        else {
          const envelope = assertProtocolEnvelope(parsed.value);
          if (!envelope.ok) {
            errors.push(envelope.error);
          } else {
            const report = envelope.value;
            for (const id of REQUIRED_ADAPTERS) {
              if (!report.adapters?.includes(id)) errors.push(`doctor missing ${id} adapter`);
            }
            if (!report.providers?.some((provider) => provider.id === 'deepseek'))
              errors.push('doctor missing deepseek provider');
          }
        }
        if (!assertNoSecrets(result.stdout, secrets).ok) errors.push('doctor leaked a secret');
        return { ok: errors.length === 0, errors };
      },
    },
    {
      name: 'setup (proxy none)',
      allowProxyFallback: false,
      run: () =>
        spawnTty({
          args: ['setup'],
          env: { XDG_CONFIG_HOME: configHome },
          input: ['2\n', '\n'],
          timeoutMs: 30_000,
        }),
      assert: (result) => {
        const errors = [];
        if (!assertExitCode(result, 0).ok) errors.push(assertExitCode(result, 0).error);
        if (!assertContains(result.stdout, 'setup complete').ok)
          errors.push('setup did not complete');
        if (!assertNoSecrets(`${result.stdout}${result.stderr}`, secrets).ok)
          errors.push('setup leaked a secret');
        return { ok: errors.length === 0, errors };
      },
    },
    {
      name: 'list',
      allowProxyFallback: false,
      run: () =>
        spawn({ args: ['list', feedUrl, '--limit', '2', '--json'], env: {}, timeoutMs: 60_000 }),
      assert: jsonAssert(parseJson, (envelope) => {
        if (!Array.isArray(envelope.items) || envelope.items.length !== corpus.entryCount) {
          return {
            ok: false,
            error: `expected ${corpus.entryCount} items, got ${envelope.items?.length}`,
          };
        }
        if (envelope.items[0]?.canonicalUrl !== articleUrl) {
          return { ok: false, error: 'first item does not link the article' };
        }
        if (envelope.truncated !== false)
          return { ok: false, error: 'feed unexpectedly truncated' };
        return { ok: true };
      }),
    },
    {
      name: 'list discovered feed',
      allowProxyFallback: false,
      run: () =>
        spawn({ args: ['list', articleUrl, '--limit', '2', '--json'], env: {}, timeoutMs: 60_000 }),
      assert: jsonAssert(parseJson, (envelope) => {
        if (!Array.isArray(envelope.items) || envelope.items.length !== corpus.entryCount) {
          return {
            ok: false,
            error: `expected ${corpus.entryCount} items, got ${envelope.items?.length}`,
          };
        }
        if (envelope.items[0]?.canonicalUrl !== articleUrl) {
          return { ok: false, error: 'first item does not link the article' };
        }
        if (envelope.truncated !== false)
          return { ok: false, error: 'feed unexpectedly truncated' };
        return { ok: true };
      }),
    },
    {
      name: 'extract article',
      allowProxyFallback: false,
      run: () =>
        spawn({
          args: ['extract', articleUrl, '--article', '--json'],
          env: {},
          timeoutMs: 60_000,
        }),
      assert: jsonAssert(parseJson, (doc) => {
        if (doc.sourceType !== 'article') return { ok: false, error: 'wrong sourceType' };
        if (typeof doc.text !== 'string' || !doc.text.includes(corpus.marker)) {
          return { ok: false, error: 'article text missing marker' };
        }
        if (doc.provenance?.adapterId !== 'article') {
          return { ok: false, error: 'wrong provenance adapterId' };
        }
        return { ok: true };
      }),
    },
    {
      name: 'extract discovered feed',
      allowProxyFallback: false,
      run: () =>
        spawn({
          args: ['extract', articleUrl, '--feed', '--limit', '2', '--json'],
          env: {},
          timeoutMs: 60_000,
        }),
      assert: jsonAssert(parseJson, (envelope) => {
        if (!Array.isArray(envelope.items) || envelope.items.length !== corpus.entryCount) {
          return { ok: false, error: `expected ${corpus.entryCount} items` };
        }
        const doc = envelope.items[0]?.document;
        if (doc?.sourceType !== 'article')
          return { ok: false, error: 'linked item not extracted as article' };
        if (typeof doc.text !== 'string' || !doc.text.includes(corpus.marker)) {
          return { ok: false, error: 'linked article text missing marker' };
        }
        if (envelope.truncated !== false)
          return { ok: false, error: 'feed unexpectedly truncated' };
        return { ok: true };
      }),
    },
    {
      name: 'extract youtube',
      allowProxyFallback: false,
      run: () =>
        spawn({
          args: ['extract', youtubeUrl, '--json'],
          env: { XDG_CONFIG_HOME: proxyUrl ? proxyConfigHome : configHome },
          timeoutMs: 120_000,
        }),
      assert: jsonAssert(parseJson, (doc) => {
        if (doc.sourceType !== 'youtube') return { ok: false, error: 'wrong sourceType' };
        if (doc.mediaType !== 'transcript') return { ok: false, error: 'wrong mediaType' };
        if (typeof doc.text !== 'string' || doc.text.trim() === '') {
          return { ok: false, error: 'empty transcript' };
        }
        if (doc.metadata?.videoId !== youtubeVideoId(youtubeUrl)) {
          return { ok: false, error: 'video id mismatch' };
        }
        youtubeText = doc.text;
        return { ok: true };
      }),
    },
    {
      name: 'extract feed',
      allowProxyFallback: false,
      run: () =>
        spawn({ args: ['extract', feedUrl, '--limit', '2', '--json'], env: {}, timeoutMs: 60_000 }),
      assert: jsonAssert(parseJson, (envelope) => {
        if (!Array.isArray(envelope.items) || envelope.items.length !== corpus.entryCount) {
          return { ok: false, error: `expected ${corpus.entryCount} items` };
        }
        const doc = envelope.items[0]?.document;
        if (doc?.sourceType !== 'article')
          return { ok: false, error: 'linked item not extracted as article' };
        if (typeof doc.text !== 'string' || !doc.text.includes(corpus.marker)) {
          return { ok: false, error: 'linked article text missing marker' };
        }
        if (envelope.truncated !== false)
          return { ok: false, error: 'feed unexpectedly truncated' };
        return { ok: true };
      }),
    },
    {
      name: 'list hacker news',
      allowProxyFallback: false,
      run: () =>
        spawn({
          args: ['list', HACKER_NEWS_FRONT_PAGE, '--limit', '2', '--json'],
          env: {},
          timeoutMs: 60_000,
        }),
      assert: jsonAssert(parseJson, (envelope) => {
        if (envelope.collection?.id !== 'hackernews:list:top') {
          return { ok: false, error: 'wrong collection id' };
        }
        if (!Array.isArray(envelope.items) || envelope.items.length !== 2) {
          return { ok: false, error: 'expected 2 items' };
        }
        for (const item of envelope.items) {
          if (!/^hackernews:item:\d+$/.test(String(item.id))) {
            return { ok: false, error: 'item id is not a Hacker News item id' };
          }
          if (typeof item.metadata?.hnId !== 'number') {
            return { ok: false, error: 'item metadata missing hnId' };
          }
        }
        return { ok: true };
      }),
    },
    {
      name: 'extract hacker news item',
      allowProxyFallback: false,
      run: () =>
        spawn({
          args: ['extract', HACKER_NEWS_ITEM, '--hn-content', 'both', '--json'],
          env: {},
          timeoutMs: 120_000,
        }),
      assert: jsonAssert(parseJson, (doc) => {
        if (doc.sourceType !== 'hackernews') return { ok: false, error: 'wrong sourceType' };
        if (doc.id !== 'hackernews:item:8863') return { ok: false, error: 'wrong item id' };
        if (doc.metadata?.hnContent !== 'both') return { ok: false, error: 'wrong hnContent' };
        // The 2007 discussion is fixed; the linked page may be gone, which `both` tolerates.
        if (typeof doc.text !== 'string' || !doc.text.includes('[BrandonM]')) {
          return { ok: false, error: 'discussion text missing known comment' };
        }
        if (doc.provenance?.adapterId !== 'hackernews') {
          return { ok: false, error: 'wrong provenance adapterId' };
        }
        return { ok: true };
      }),
    },
    ...buildCorpusScenarios(ctx, spawn, spawnTty),
    {
      name: 'process file',
      allowProxyFallback: false,
      run: () =>
        spawnTty({
          args: ['process', inputFile, '--prompt', 'Reply with exactly: OK', '--json', '--quiet'],
          env: {
            OWLIE_PROVIDER: 'deepseek',
            DEEPSEEK_API_KEY: apiKey,
            DEEPSEEK_MODEL: 'deepseek-chat',
          },
          timeoutMs: 120_000,
        }),
      assert: jsonAssert(parseJson, (result) => {
        if (result.format !== 'text') return { ok: false, error: 'wrong result format' };
        if (!assertMatch(result.output, /OK/i).ok)
          return { ok: false, error: 'output missing OK marker' };
        if (!result.metadata?.model) return { ok: false, error: 'missing model metadata' };
        return { ok: true };
      }),
    },
    {
      name: 'extract → process pipeline',
      prerequisites: ['extract youtube'],
      // Pipe the validated live transcript, not a second request to YouTube.
      allowProxyFallback: false,
      run: () => {
        if (youtubeText === undefined) {
          return {
            status: 1,
            stdout: '',
            stderr: 'No validated live YouTube transcript to process',
          };
        }
        return spawn({
          args: ['process', '--prompt', 'Reply with exactly: OK', '--json'],
          env: {
            OWLIE_PROVIDER: 'deepseek',
            DEEPSEEK_API_KEY: apiKey,
            DEEPSEEK_MODEL: 'deepseek-chat',
          },
          input: youtubeText,
          timeoutMs: 120_000,
        });
      },
      assert: jsonAssert(parseJson, (result) => {
        if (result.format !== 'text') return { ok: false, error: 'wrong result format' };
        if (!assertMatch(result.output, /OK/i).ok)
          return { ok: false, error: 'output missing OK marker' };
        return { ok: true };
      }),
    },
    {
      name: 'process feed --each',
      allowProxyFallback: false,
      run: () =>
        spawnTty({
          args: [
            'process',
            feedUrl,
            '--each',
            '--limit',
            '2',
            '--prompt',
            'Reply with exactly: OK',
            '--quiet',
          ],
          env: {
            OWLIE_PROVIDER: 'deepseek',
            DEEPSEEK_API_KEY: apiKey,
            DEEPSEEK_MODEL: 'deepseek-chat',
          },
          timeoutMs: 120_000,
        }),
      assert: (result) => {
        if (!assertExitCode(result, 0).ok) return assertExitCode(result, 0);
        const parsed = parseJsonLines(result.stdout);
        if (!parsed.ok) return { ok: false, errors: [parsed.error] };
        if (parsed.records.length !== corpus.entryCount) {
          return {
            ok: false,
            errors: [`expected ${corpus.entryCount} records, got ${parsed.records.length}`],
          };
        }
        const record = parsed.records[0];
        if (record?.item?.url !== articleUrl)
          return { ok: false, errors: ['record item missing article url'] };
        if (record?.error) return { ok: false, errors: [`record failed: ${record.error.message}`] };
        if (!assertMatch(record?.result?.output, /OK/i).ok) {
          return { ok: false, errors: ['record output missing OK marker'] };
        }
        if (!assertNoSecrets(result.stdout, secrets).ok) {
          return { ok: false, errors: ['process output leaked a secret'] };
        }
        return { ok: true, errors: [] };
      },
    },
    {
      name: 'process --each discovered feed',
      allowProxyFallback: false,
      run: () =>
        spawnTty({
          args: [
            'process',
            articleUrl,
            '--each',
            '--limit',
            '2',
            '--prompt',
            'Reply with exactly: OK',
            '--quiet',
          ],
          env: {
            OWLIE_PROVIDER: 'deepseek',
            DEEPSEEK_API_KEY: apiKey,
            DEEPSEEK_MODEL: 'deepseek-chat',
          },
          timeoutMs: 120_000,
        }),
      assert: (result) => {
        if (!assertExitCode(result, 0).ok) return assertExitCode(result, 0);
        const parsed = parseJsonLines(result.stdout);
        if (!parsed.ok) return { ok: false, errors: [parsed.error] };
        if (parsed.records.length !== corpus.entryCount) {
          return {
            ok: false,
            errors: [`expected ${corpus.entryCount} records, got ${parsed.records.length}`],
          };
        }
        const record = parsed.records[0];
        if (record?.item?.url !== articleUrl)
          return { ok: false, errors: ['record item missing article url'] };
        if (record?.error) return { ok: false, errors: [`record failed: ${record.error.message}`] };
        if (!assertMatch(record?.result?.output, /OK/i).ok) {
          return { ok: false, errors: ['record output missing OK marker'] };
        }
        if (!assertNoSecrets(result.stdout, secrets).ok) {
          return { ok: false, errors: ['process output leaked a secret'] };
        }
        return { ok: true, errors: [] };
      },
    },
    {
      name: 'deadline cancellation',
      allowProxyFallback: false,
      // Cancellation is this scenario's success outcome.
      expectedExitCode: 130,
      run: () =>
        spawn({
          args: ['list', feedUrl, '--timeout-ms', '1', '--json'],
          env: {},
          timeoutMs: 30_000,
        }),
      assert: (result) => {
        const errors = [];
        if (!assertExitCode(result, 130).ok) errors.push(assertExitCode(result, 130).error);
        const parsed = parseJsonLines(result.stderr);
        if (!parsed.ok) {
          errors.push(parsed.error);
        } else if (!parsed.records.some((record) => record.kind === 'cancelled')) {
          errors.push('missing cancelled terminal record');
        }
        return { ok: errors.length === 0, errors };
      },
    },
  ];

  return scenarios;
}
