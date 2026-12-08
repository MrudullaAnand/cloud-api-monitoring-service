// The site's settings come from /config.json, which Terraform writes into the S3 bucket.
// They are public by design (anyone can read them in the browser): no secrets in here.

export interface AppConfig {
  api_url: string; // e.g. https://abc123.execute-api.eu-north-1.amazonaws.com
  user_pool_id: string; // e.g. eu-north-1_AbCdEf123
  app_client_id: string;
  aws_region: string;
}

export class ConfigError extends Error {}

export async function loadConfig(): Promise<AppConfig> {
  let response: Response;
  try {
    response = await fetch("/config.json", { cache: "no-store" });
  } catch {
    throw new ConfigError("Could not download /config.json. Check your connection and reload the page.");
  }
  if (!response.ok) {
    throw new ConfigError(
      `/config.json is missing (HTTP ${response.status}). It is created by terraform apply; for local development copy web/config.example.json to web/public/config.json.`,
    );
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new ConfigError("/config.json is not valid JSON.");
  }
  return validateConfig(raw);
}

export function validateConfig(raw: unknown): AppConfig {
  const value = (raw ?? {}) as Record<string, unknown>;
  const missing = ["api_url", "user_pool_id", "app_client_id", "aws_region"].filter(
    (key) => typeof value[key] !== "string" || (value[key] as string).length === 0,
  );
  if (missing.length > 0) throw new ConfigError(`/config.json is missing: ${missing.join(", ")}.`);
  const config = value as unknown as AppConfig;
  if (!/^https:\/\//.test(config.api_url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(config.api_url)) {
    throw new ConfigError("/config.json: api_url must start with https://");
  }
  return { ...config, api_url: config.api_url.replace(/\/+$/, "") };
}
