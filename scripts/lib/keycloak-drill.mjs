// SPDX-License-Identifier: Apache-2.0
import { randomBytes, randomUUID } from 'node:crypto';

export function requireRunner(env, busy, endpoint) {
  if (env.RUNNER_OS !== 'Linux' || env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted'
    || env.DOCKER_HOST || env.DOCKER_CONTEXT || busy || !['unix:///var/run/docker.sock', 'unix:///run/docker.sock'].includes(endpoint))
    throw new Error('DEDICATED_RUNNER_REQUIRED');
}

export function createDrill(callback) {
  if (!/^http:\/\/localhost:[1-9][0-9]{3,4}\/v2\/auth\/callback$/u.test(callback) || new URL(callback).href !== callback)
    throw new Error('UNSAFE_CALLBACK');
  const tenants = ['builtin', 'sales', 'isolation'];
  const fresh = () => randomBytes(26).toString('hex');
  const realm = { realm: 'mn-e71-' + randomUUID(), enabled: true, sslRequired: 'none',
    registrationAllowed: false, resetPasswordAllowed: false, rememberMe: false,
    clients: tenants.map(tenant => ({
      clientId: 'mn-' + tenant, enabled: true, protocol: 'openid-connect', publicClient: tenant !== 'sales',
      ...(tenant === 'sales' ? { secret: fresh(), clientAuthenticatorType: 'client-secret' } : {}),
      standardFlowEnabled: true, implicitFlowEnabled: false, directAccessGrantsEnabled: false,
      redirectUris: [callback], attributes: { 'pkce.code.challenge.method': 'S256', 'id.token.signed.response.alg': 'RS256' },
    })),
    users: [...tenants, 'member'].map(name => ({ id: randomUUID(), username: 'test-' + name,
      firstName: 'Test', lastName: name, email: name + '@example.invalid', enabled: true, emailVerified: true,
      credentials: [{ type: 'password', value: fresh(), temporary: false }],
    })),
  };
  return { realm, tenants };
}
