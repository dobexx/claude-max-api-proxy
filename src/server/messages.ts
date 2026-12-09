/**
 * User-facing messages shared by the request handlers.
 *
 * Everything here ends up in chat clients (OpenWebUI shows it in the chat).
 * The texts are deliberately neutral: no account names, organizations, login
 * state, admin paths or raw upstream/CLI messages. The details go to the
 * server log (logCliError) and /admin/accounts only.
 */

/** Generic "try again later" - also used for an expired or missing login */
export const SERVICE_UNAVAILABLE_MESSAGE =
  "Der KI-Dienst ist vorübergehend nicht verfügbar. Bitte in ein paar Minuten erneut versuchen.";

/** Login expired / missing: the client only learns that the service is unavailable */
export const AUTH_EXPIRED_MESSAGE = SERVICE_UNAVAILABLE_MESSAGE;

/** Outage at the provider (Cloudflare block) - transient */
export const UPSTREAM_BLOCKED_MESSAGE =
  "Der KI-Dienst ist gerade gestört. Bitte in ein, zwei Minuten erneut versuchen.";

export const LIMIT_MESSAGE = "Das Nutzungslimit ist gerade erreicht. Bitte später erneut versuchen.";

export const OVERLOADED_MESSAGE = "Das Modell ist gerade überlastet. Bitte gleich erneut versuchen.";

export const MODEL_UNAVAILABLE_MESSAGE = "Das gewählte Modell ist nicht verfügbar.";

export const INTERNAL_ERROR_MESSAGE =
  "Bei der Verarbeitung ist ein Fehler aufgetreten. Bitte erneut versuchen.";

export function rejectedMessage(status: number): string {
  return `Die Anfrage wurde abgelehnt (HTTP ${status}).`;
}
