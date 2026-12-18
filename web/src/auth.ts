/**
 * Sign-in for the web app.
 *
 * The web container writes /config.json at start-up from its environment (see nginx.conf.template):
 *   authMode "dev"    the development sign-in: pick a directory user (local machine, lab server)
 *   authMode "entra"  Microsoft Entra ID through MSAL (Microsoft Authentication Library), in Azure
 *
 * Entra flow (authorization code flow with PKCE, done by MSAL): the browser is redirected to Microsoft's sign-in
 * page and back; MSAL then gets an access token for the API's scope and renews it silently. The API checks that
 * token (api/src/auth.ts). No secret is stored in the browser app.
 */
import type { PublicClientApplication } from '@azure/msal-browser';
import { setTokenProvider } from './api';

export interface WebConfig {
  authMode: 'dev' | 'entra';
  clientId: string; // the web app's (single-page app) registration in Entra ID
  tenantId: string;
  apiScope: string; // e.g. api://<api-client-id>/access_as_user
}

const DEV: WebConfig = { authMode: 'dev', clientId: '', tenantId: '', apiScope: '' };

export async function loadConfig(): Promise<WebConfig> {
  try {
    const res = await fetch('/config.json', { cache: 'no-store' });
    const c = res.ok ? await res.json() : null;
    if (c?.authMode === 'entra' && c.clientId && c.tenantId && c.apiScope) return c;
  } catch {
    // The Vite dev server has no /config.json: development sign-in.
  }
  return DEV;
}

let msal: PublicClientApplication | null = null;

/** Prepares MSAL and finishes a sign-in redirect. Returns true when someone is signed in. */
export async function startEntra(cfg: WebConfig): Promise<boolean> {
  const { PublicClientApplication, InteractionRequiredAuthError } = await import('@azure/msal-browser');
  msal = new PublicClientApplication({
    auth: { clientId: cfg.clientId, authority: `https://login.microsoftonline.com/${cfg.tenantId}`, redirectUri: window.location.origin },
    cache: { cacheLocation: 'sessionStorage' },
  });
  await msal.initialize();
  const result = await msal.handleRedirectPromise();
  const account = result?.account ?? msal.getAllAccounts()[0];
  if (!account) return false;
  msal.setActiveAccount(account);
  setTokenProvider(async () => {
    try {
      return (await msal!.acquireTokenSilent({ scopes: [cfg.apiScope], account })).accessToken;
    } catch (e) {
      // The session expired or consent is needed: go back to Microsoft's sign-in page.
      if (e instanceof InteractionRequiredAuthError) await msal!.acquireTokenRedirect({ scopes: [cfg.apiScope] });
      throw e;
    }
  });
  return true;
}

export const signInEntra = (cfg: WebConfig) => msal!.loginRedirect({ scopes: [cfg.apiScope] });
export const signOutEntra = () => msal?.logoutRedirect();
