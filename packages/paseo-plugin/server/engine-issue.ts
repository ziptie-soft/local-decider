/**
 * The status `detail` the plugin shows: the gateway's engine diagnosis (why it failed and how to
 * fix it, or a warning) when it sends one, else its plain `detail` exactly as an older gateway
 * sent it.
 */
import { engineIssueText } from './core/engine-health.ts';

const MAX_DETAIL = 300;
const MAX_ISSUE = 600;

/** `<reason>. Fix: <hint>` from `/health`'s engineError or first warning; the raw detail otherwise. */
export function statusDetail(health: unknown): string | null {
  const issue = engineIssueText(health, MAX_ISSUE);
  if (issue !== null) return issue;
  const detail = (health as { detail?: unknown } | null)?.detail;
  return typeof detail === 'string' ? detail.slice(0, MAX_DETAIL) : null;
}
