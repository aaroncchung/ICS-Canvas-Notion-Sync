import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { z } from "zod";

const tokenUrl = "https://oauth2.googleapis.com/token";

export interface CalendarConfig {
  calendarId: string;
  owner: string;
  email: string;
  key: KeyObject;
}

export function calendarConfig(
  env: NodeJS.ProcessEnv,
  sourceId: string,
): CalendarConfig | undefined {
  const calendarId = env.GOOGLE_CALENDAR_ID?.trim();
  const json = env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (!calendarId && !json) return;
  if (!calendarId || calendarId === "primary" || !calendarId.includes("@") || !json) {
    throw new Error(
      "Set both GOOGLE_CALENDAR_ID (dedicated calendar) and GOOGLE_SERVICE_ACCOUNT_JSON",
    );
  }
  try {
    const account = z
      .object({
        type: z.literal("service_account"),
        client_email: z.email(),
        private_key: z.string(),
      })
      .parse(JSON.parse(json));
    const key = createPrivateKey(account.private_key);
    if (key.asymmetricKeyType !== "rsa") throw new Error();
    // Scope cleanup to one assignments database, even if multiple syncs share a calendar.
    const source = sourceId.replaceAll("-", "").toLowerCase();
    const owner = createHash("sha256").update(source).digest("hex");
    return { calendarId, owner, email: account.client_email, key };
  } catch {
    throw new Error("Invalid Google service account in GOOGLE_SERVICE_ACCOUNT_JSON");
  }
}

// Never propagate transport diagnostics, OAuth responses or Google error bodies to run logs.
export async function googleRequest(
  url: string,
  options: RequestInit,
  action: string,
): Promise<Response> {
  try {
    return await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new Error(`Google Calendar ${action} request failed`);
  }
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

export async function accessToken(config: CalendarConfig): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    iss: config.email,
    scope: "https://www.googleapis.com/auth/calendar.events",
    aud: tokenUrl,
    iat,
    exp: iat + 3600,
  };
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode(claims)}`;
  const signature = sign("RSA-SHA256", Buffer.from(unsigned), config.key).toString("base64url");
  const response = await googleRequest(
    tokenUrl,
    {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsigned}.${signature}`,
      }),
    },
    "authentication",
  );
  if (!response.ok)
    throw new Error(`Google Calendar authentication failed (HTTP ${response.status})`);
  try {
    return z.object({ access_token: z.string().min(1) }).parse(await response.json()).access_token;
  } catch {
    throw new Error("Invalid Google Calendar authentication response");
  }
}
