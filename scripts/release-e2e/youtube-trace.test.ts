import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('logs only the request stage and allowlisted status or error code', () => {
  const preload = fileURLToPath(new URL('./youtube-trace.mjs', import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      preload,
      '--input-type=module',
      '-e',
      `import { channel } from 'node:diagnostics_channel';
      const request = {path:'/youtubei/v1/player?key=private', headers:['secret']};
      channel('undici:request:headers').publish({request, response:{statusCode:403}});
      channel('undici:request:error').publish({request, error:{code:'ECONNRESET', message:'secret'}});
      channel('undici:request:error').publish({request, error:{code:'secret'}});`,
    ],
    { encoding: 'utf8' },
  );
  expect(result.status).toBe(0);
  expect(result.stderr.trim().split(/\r?\n/)).toEqual([
    'youtube-trace player http=403',
    'youtube-trace player error=ECONNRESET',
    'youtube-trace player error=other',
  ]);
});
