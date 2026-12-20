export type Session = {
  cookies: Record<string, string>;
  headers: Record<string, string>;
  queryParams: Record<string, string>;
};

export const emptySession: Session = {
  cookies: {},
  headers: {},
  queryParams: {},
};

export function mergeSession(base: Session, override: Partial<Session>): Session {
  return {
    cookies: { ...base.cookies, ...override.cookies },
    headers: { ...base.headers, ...override.headers },
    queryParams: { ...base.queryParams, ...override.queryParams },
  };
}
