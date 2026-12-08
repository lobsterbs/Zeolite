

export const CORS_RESPONSE_HEADERS = [
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-expose-headers",
  "access-control-max-age",
] as const;

/** Engine CORS values for one engine-route response. Pure. */
export function engineCorsValues(
  engineOrigin: string,
  credentials: string,
): Record<string, string> {
  if (credentials === "omit") {
    return { "access-control-allow-origin": "*" };
  }
  return {
    "access-control-allow-origin": engineOrigin,
    "access-control-allow-credentials": "true",
  };
}


export function applyEngineCors(
  out: Headers,
  engineOrigin: string,
  credentials: string,
): void {
  for (const k of CORS_RESPONSE_HEADERS) out.delete(k);
  for (const [k, v] of Object.entries(engineCorsValues(engineOrigin, credentials))) {
    out.set(k, v);
  }
}
