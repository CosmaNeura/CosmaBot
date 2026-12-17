import {request} from 'node:http';
import {isText} from './inputs.mjs';

const maxBytes = 4096;
const deadlineMs = 500;

export function loopbackProposal({port} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('Invalid loopback port');
  return ({heard, candidates}) => {
    if (!isText(heard) || !Array.isArray(candidates) || !candidates.length ||
        candidates.length > 8 || !Array.from(candidates).every(isText)) {
      return Promise.resolve(null);
    }
    const body = JSON.stringify({heard, candidates});
    if (Buffer.byteLength(body) > maxBytes) return Promise.resolve(null);
    return new Promise((resolve) => {
      const connection = request({
        hostname: '127.0.0.1', port, path: '/chart-match', method: 'POST', agent: false,
        headers: {'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body)},
      }, (response) => {
        if (response.statusCode !== 200) {
          response.destroy();
          finish(null);
          return;
        }
        const chunks = [];
        let count = 0;
        response.on('data', (chunk) => {
          count += chunk.length;
          if (count > maxBytes) {
            response.destroy();
            finish(null);
          } else {
            chunks.push(chunk);
          }
        });
        response.on('error', () => finish(null));
        response.on('aborted', () => finish(null));
        response.on('end', () => {
          try {
            const proposal = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(typeof proposal === 'string' && candidates.includes(proposal) ? proposal : null);
          } catch {
            finish(null);
          }
        });
      });
      const deadline = setTimeout(() => {
        connection.destroy();
        finish(null);
      }, deadlineMs);
      function finish(proposal) {
        clearTimeout(deadline);
        resolve(proposal);
      }
      connection.on('error', () => finish(null));
      connection.end(body);
    });
  };
}
