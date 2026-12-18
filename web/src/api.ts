// Thin API client. The access token comes from a provider: Microsoft Entra ID (MSAL, see auth.ts) in Azure,
// or the development sign-in (/dev/token, kept in sessionStorage) locally.
const KEY = 'iefms-token';
export const getToken = () => sessionStorage.getItem(KEY);
export const setToken = (t: string | null) => (t ? sessionStorage.setItem(KEY, t) : sessionStorage.removeItem(KEY));
let tokenProvider: () => Promise<string | null> = async () => getToken();
export const setTokenProvider = (p: () => Promise<string | null>) => (tokenProvider = p);

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function authHeader(): Promise<Record<string, string>> {
  const token = await tokenProvider();
  return token ? { authorization: `Bearer ${token}` } : {};
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(await authHeader()), ...(init.headers || {}) },
  });
  if (res.status === 401) setToken(null);
  if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
}

/** Attachments need the token too, so they are fetched and saved instead of opened as plain links. */
export async function download(id: string, fileName: string) {
  const res = await fetch(`/api/attachments/${id}`, { headers: await authHeader() });
  if (!res.ok) throw new ApiError(res.status, 'Download failed');
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement('a'), { href: url, download: fileName });
  a.click();
  URL.revokeObjectURL(url);
}

export interface Me {
  userId: string;
  email: string;
  name: string;
  groups: string[];
  roles: string[];
  aclLevel: number;
}
export interface RequestItem {
  id: string;
  request_no: string;
  subject: string;
  status: string;
  priority: string | null;
  request_type: string | null;
  location: string | null;
  created_at: string;
  escalated: boolean;
  restricted: boolean;
  requester: string | null;
}
export interface RequestDetail extends RequestItem {
  body_html: string;
  target_date: string | null;
  notes_unid: string;
  can_edit: boolean;
  assignees: { name: string; email: string | null }[];
  comments: { id: string; body_html: string; created_at: string; author: string | null }[];
  approvals: { id: string; decision: string | null; cost: string; decided_at: string; approver: string | null }[];
  attachments: { id: string; file_name: string; size_bytes: number }[];
}
