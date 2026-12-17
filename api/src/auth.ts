/**
 * Authentication: who is calling?
 *
 * In Azure, users sign in with Microsoft Entra ID (formerly Azure AD) and the React app sends an access token.
 * The API verifies the token's signature against Entra's public keys (JWKS) and reads the claims:
 *   oid (user object id), preferred_username (email), name, groups, roles (app roles like Admin).
 *
 * Locally there is no Entra tenant, so AUTH_MODE=dev issues tokens with THE SAME claim names, signed with a
 * local secret. Everything after verification (the authorization rules) is identical in both modes.
 */
import type { NextFunction, Request, Response } from 'express';
import { SignJWT, jwtVerify, createRemoteJWKSet, type JWTPayload } from 'jose';
import { pool } from './db.js';

const mode = process.env.AUTH_MODE || 'dev';
const devSecret = new TextEncoder().encode(process.env.DEV_JWT_SECRET || 'local-dev-only-secret-change-me');
const tenant = process.env.ENTRA_TENANT_ID;
const audience = process.env.ENTRA_API_AUDIENCE; // e.g. api://iefms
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
    if (!jwks || !audience) throw new Error('ENTRA_TENANT_ID and ENTRA_API_AUDIENCE are required in entra mode');
    return (await jwtVerify(token, jwks, { audience, issuer: `https://login.microsoftonline.com/${tenant}/v2.0` })).payload;
  }
  return (await jwtVerify(token, devSecret, { issuer: 'iefms-dev', audience: 'api://iefms' })).payload;
}

/** Express middleware: 401 without a valid token; otherwise req.caller is set. */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer /, '');
  if (!token) return res.status(401).json({ error: 'Sign in required' });
  try {
    const p = await verify(token);
    // In Entra mode the user row is matched by email (a real build stores the Entra oid on the user row).
    const row = (await pool.query('SELECT id FROM users WHERE lower(email) = lower($1)', [p.preferred_username])).rows[0];
    if (!row) return res.status(403).json({ error: 'No IEFMS account for this user' });
    req.caller = { userId: row.id, email: String(p.preferred_username), name: String(p.name), groups: (p.groups as string[]) || [], roles: (p.roles as string[]) || [] };
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

export const authMode = mode;
