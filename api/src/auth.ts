/**
 * Authentication: who is calling?
 *
 * In Azure, users sign in with Microsoft Entra ID (formerly Azure AD) and the React app sends an access token.
 * The API checks the token's signature against Entra's published public keys (the JWKS, JSON Web Key Set),
 * its issuer (our tenant) and its audience (this API), then reads the claims:
 *   oid (the user's object ID: stable, never reused), preferred_username, name, groups, roles.
 * The user is matched on oid, never on the e-mail address (preferred_username), which can change or be reused.
 *
 * Authorization (Readers fields, ACL levels, groups, roles) is decided in the database from data migrated out of
 * Notes, not from the token's groups/roles claims: one source of truth for the migrated security model.
 *
 * Locally there is no Entra tenant, so AUTH_MODE=dev issues tokens with THE SAME claim names, signed with a
 * local secret. Everything after verification is identical in both modes.
 *
 * AUTH_MODE must be set explicitly in production. A missing or misspelt value stops the API at start-up instead of
 * quietly falling back to the development sign-in (that fallback would let anyone sign in as anyone).
 */
import type { NextFunction, Request, Response } from 'express';
import { SignJWT, jwtVerify, createRemoteJWKSet, type JWTPayload } from 'jose';
import { pool } from './db.js';

const production = process.env.NODE_ENV === 'production';
const mode = process.env.AUTH_MODE ?? (production ? undefined : 'dev');
if (mode !== 'dev' && mode !== 'entra') throw new Error(`AUTH_MODE must be "dev" or "entra" (got ${JSON.stringify(mode)})`);
if (mode === 'dev' && production && !process.env.DEV_JWT_SECRET) throw new Error('DEV_JWT_SECRET is required when AUTH_MODE=dev runs in production');
const devSecret = new TextEncoder().encode(process.env.DEV_JWT_SECRET || 'local-dev-only-secret-change-me');
const tenant = process.env.ENTRA_TENANT_ID;
// For v2.0 access tokens the audience is the API app registration's Application (client) ID, a GUID.
// (Set "accessTokenAcceptedVersion": 2 in that app registration's manifest so Entra issues v2.0 tokens.)
const audience = process.env.ENTRA_API_AUDIENCE;
if (mode === 'entra' && (!tenant || !audience)) throw new Error('ENTRA_TENANT_ID and ENTRA_API_AUDIENCE are required when AUTH_MODE=entra');
const jwks = tenant ? createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`)) : null;

export interface Caller {
  userId: string;
  email: string;
  name: string;
  groups: string[];
  roles: string[];
}
declare module 'express-serve-static-core' {
  interface Request {
    caller?: Caller;
  }
}

/** DEV ONLY: a token for a directory user, shaped like an Entra ID access token. */
export async function devToken(email: string): Promise<string | null> {
  const u = (
    await pool.query(
      `SELECT u.id, u.email, u.display_name,
              coalesce(array_agg(DISTINCT g.group_name) FILTER (WHERE g.group_name IS NOT NULL), '{}') AS groups,
              coalesce(array_agg(DISTINCT r.role_name) FILTER (WHERE r.role_name IS NOT NULL), '{}') AS roles
       FROM users u LEFT JOIN user_groups g ON g.user_id = u.id LEFT JOIN user_roles r ON r.user_id = u.id
       WHERE lower(u.email) = lower($1) GROUP BY u.id`,
      [email],
    )
  ).rows[0];
  if (!u) return null;
  return new SignJWT({ oid: u.id, preferred_username: u.email, name: u.display_name, groups: u.groups, roles: u.roles })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('iefms-dev')
    .setAudience('api://iefms')
    .setIssuedAt()
    .setExpirationTime('8h')
    .sign(devSecret);
}

async function verify(token: string): Promise<JWTPayload> {
  if (mode === 'entra') {
    return (await jwtVerify(token, jwks!, { audience, issuer: `https://login.microsoftonline.com/${tenant}/v2.0`, algorithms: ['RS256'] })).payload;
  }
  return (await jwtVerify(token, devSecret, { issuer: 'iefms-dev', audience: 'api://iefms', algorithms: ['HS256'] })).payload;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Express middleware: 401 without a valid token; otherwise req.caller is set. */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer /, '');
  if (!token) return res.status(401).json({ error: 'Sign in required' });
  try {
    const p = await verify(token);
    if (typeof p.oid !== 'string' || !UUID.test(p.oid)) return res.status(401).json({ error: 'Token has no user object ID' });
    // Matched on the object ID. Entra: the users.entra_oid column (npm run link-entra). Dev: the token carries users.id.
    const row = (await pool.query(`SELECT id FROM users WHERE ${mode === 'entra' ? 'entra_oid' : 'id'} = $1`, [p.oid])).rows[0];
    if (!row) return res.status(403).json({ error: 'No IEFMS account for this user' });
    req.caller = { userId: row.id, email: String(p.preferred_username), name: String(p.name), groups: (p.groups as string[]) || [], roles: (p.roles as string[]) || [] };
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

export const authMode = mode;
