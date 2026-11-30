// The login with the OIDC provider, with openid-client: authorization code flow with PKCE, state and nonce;
// sign-out; the session check (refreshing the offline token, and revoking it at sign-out).
import * as client from 'openid-client';
import type { Config, MfaClaim } from './config.js';

export type LoginResult = {
  iss: string;
  sub: string;
  email: string;
  emailVerified: boolean;
  hasMfa: boolean;
  authAt: number;
  idToken: string;
  /** The offline refresh token (with the session check), or '' */
  refreshToken: string;
  /** How long the provider keeps the offline session without a refresh (seconds; 0: unknown or no limit) */
  refreshExpiresIn: number;
};

/** The provider's answer to a session check: still valid (with the new refresh token), ended, or no answer */
export type CheckResult = { status: 'valid'; refreshToken: string } | { status: 'ended' } | { status: 'unreachable'; reason: string };

export function hasMfa(claims: Record<string, unknown>, mfa: MfaClaim): boolean {
  const value = claims[mfa.claim];
  if (mfa.claim === 'amr') return Array.isArray(value) && value.includes(mfa.value);
  return value === mfa.value;
}

export class Oidc {
  private constructor(
    private cfg: Config,
    private config: client.Configuration,
  ) {}

  static async create(cfg: Config): Promise<Oidc> {
    const options = cfg.allowInsecureIssuer ? { execute: [client.allowInsecureRequests] } : undefined;
    const config = await client.discovery(new URL(cfg.oidcHost), cfg.oidcClientId, cfg.oidcClientSecret, undefined, options);
    return new Oidc(cfg, config);
  }

  /** The provider's issuer: the only one whose logins the portal accepts */
  get issuer(): string {
    return this.config.serverMetadata().issuer;
  }

  get redirectUri() {
    return `${this.cfg.portalUrl}/callback`;
  }

  /** The URL to send the user to; maxAge 0 asks for a fresh login (with the second factor, if the user has one).
   *  A fresh login also sends prompt=login: Keycloak skips max_age=0 within the second of the last login. */
  async start(maxAge?: number) {
    const verifier = client.randomPKCECodeVerifier();
    const state = client.randomState();
    const nonce = client.randomNonce();
    const params: Record<string, string> = {
      redirect_uri: this.redirectUri,
      scope: this.cfg.sessionCheck ? 'openid email offline_access' : 'openid email',
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state,
      nonce,
    };
    if (maxAge !== undefined) params.max_age = String(maxAge);
    if (maxAge === 0) params.prompt = 'login';
    return { url: client.buildAuthorizationUrl(this.config, params).toString(), state, nonce, verifier };
  }

  /** Exchanges the code; openid-client checks state, nonce, PKCE, issuer, audience and the signature. */
  async finish(callbackPath: string, expected: { state: string; nonce: string; verifier: string }): Promise<LoginResult> {
    const tokens = await client.authorizationCodeGrant(this.config, new URL(callbackPath, this.cfg.portalUrl), {
      pkceCodeVerifier: expected.verifier,
      expectedState: expected.state,
      expectedNonce: expected.nonce,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims) throw new Error('No ID token');
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
    if (!email) throw new Error('The ID token has no email address (scope email)');
    if (this.cfg.sessionCheck && !tokens.refresh_token)
      throw new Error('The provider gave no refresh token: allow the scope offline_access for this client, or set OIDC_SESSION_CHECK=false');
    return {
      iss: claims.iss,
      sub: claims.sub,
      email,
      emailVerified: claims.email_verified === true,
      hasMfa: hasMfa(claims, this.cfg.mfaClaim),
      authAt: typeof claims.auth_time === 'number' ? claims.auth_time : Math.floor(Date.now() / 1000),
      idToken: tokens.id_token!,
      refreshToken: this.cfg.sessionCheck ? tokens.refresh_token! : '',
      refreshExpiresIn: typeof tokens.refresh_expires_in === 'number' ? tokens.refresh_expires_in : 0,
    };
  }

  /** The session check: does the provider still accept the refresh token? Only an explicit refusal
   *  (invalid_grant) ends the session; when the provider can't be reached, the session stays. */
  async check(refreshToken: string): Promise<CheckResult> {
    try {
      const tokens = await client.refreshTokenGrant(this.config, refreshToken);
      return { status: 'valid', refreshToken: tokens.refresh_token ?? refreshToken };
    } catch (error) {
      if (error instanceof client.ResponseBodyError && error.error === 'invalid_grant') return { status: 'ended' };
      return { status: 'unreachable', reason: (error as Error).message };
    }
  }

  /** Ends the provider's offline session of this sign-in (at sign-out). Best effort: errors are only logged. */
  async revoke(refreshToken: string) {
    if (!refreshToken) return;
    try {
      await client.tokenRevocation(this.config, refreshToken, { token_type_hint: 'refresh_token' });
    } catch (error) {
      console.warn(`Revoking a refresh token failed: ${(error as Error).message}`);
    }
  }

  endSessionUrl(idToken: string, postLogoutRedirect: string): string {
    return client
      .buildEndSessionUrl(this.config, { id_token_hint: idToken, post_logout_redirect_uri: postLogoutRedirect })
      .toString();
  }
}
