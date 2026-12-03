// Preload only for the two release scenarios that extract YouTube transcripts.
import { subscribe } from 'node:diagnostics_channel';

const codes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ETIMEDOUT',
  'ENETUNREACH',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UND_ERR_ABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_PRX_TLS',
]);

function stage(request) {
  if (request?.method === 'CONNECT') return 'proxy-connect';
  if (typeof request?.path !== 'string') return 'other';
  const path = request.path.split('?', 1)[0];
  if (path === '/watch') return 'watch';
  if (path.startsWith('/youtubei/')) return 'player';
  if (path.endsWith('/timedtext')) return 'timedtext';
  return 'other';
}

// Never log origin, actual path, query, headers, raw errors or bodies.
subscribe('undici:request:headers', ({ request, response }) => {
  const status = response?.statusCode;
  if (Number.isInteger(status)) console.error(`youtube-trace ${stage(request)} http=${status}`);
});
subscribe('undici:request:error', ({ request, error }) => {
  const code = error?.code;
  console.error(`youtube-trace ${stage(request)} error=${codes.has(code) ? code : 'other'}`);
});
