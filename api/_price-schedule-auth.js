const { createPublicKey, verify } = require('node:crypto');

const issuer = 'https://token.actions.githubusercontent.com';
const audience = 'afghanfollowers-provider-prices';
const workflow = 'afgfollowers-afg/Afghanfollowers-/.github/workflows/provider-prices.yml@refs/heads/main';

async function verifyPriceSchedule(authorization, fetchKeys = fetch, now = Date.now()) {
  const match = /^Bearer ([A-Za-z0-9._-]{1,9500})$/.exec(authorization || '');
  if (!match) return false;
  try {
    const parts = match[1].split('.');
    if (parts.length !== 3) return false;
    const [head, payload, signature] = parts;
    const header = JSON.parse(Buffer.from(head, 'base64url'));
    const claims = JSON.parse(Buffer.from(payload, 'base64url'));
    const seconds = Math.floor(now / 1000);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' ||
      claims.iss !== issuer || claims.aud !== audience ||
      claims.repository_id !== '1286518090' || claims.workflow_ref !== workflow ||
      claims.ref !== 'refs/heads/main' || claims.event_name !== 'schedule' ||
      !Number.isInteger(claims.exp) || claims.exp <= seconds ||
      !Number.isInteger(claims.nbf) || claims.nbf > seconds) return false;

    const response = await fetchKeys(issuer + '/.well-known/jwks', { signal: AbortSignal.timeout(4000) });
    if (!response.ok) return false;
    const { keys } = await response.json();
    const jwk = keys.find(key => key.kid === header.kid && key.kty === 'RSA');
    return Boolean(jwk && verify('RSA-SHA256', Buffer.from(head + '.' + payload),
      createPublicKey({ key:jwk, format:'jwk' }), Buffer.from(signature, 'base64url')));
  } catch (_) {
    return false;
  }
}

module.exports = { verifyPriceSchedule };
