/**
 * The running gateway's version against the one this plugin pins, and the commands to update it.
 * The plugin only shows these commands; it never runs npm or restarts the gateway for a version.
 */

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.]+)?$/;

/** `x.y.z` (an optional leading `v` and pre-release kept out), or null for anything else. */
export function cleanVersion(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 40) return null;
  const match = VERSION.exec(value);
  return match === null ? null : `${match[1] ?? ''}.${match[2] ?? ''}.${match[3] ?? ''}`;
}

/** Negative when `a` is older than `b`, zero when equal, positive when newer. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The command that installs the pinned gateway globally and restarts the running one. */
export function updateCommand(pinned: string): string {
  return `npm install -g @ziptie-soft/local-decider@${pinned} && local-decider gateway restart`;
}

export const VERSION_COMMAND = 'local-decider --version';

export interface VersionRow {
  readonly label: string;
  readonly hint: string;
  /** Set when the running gateway is older than the pinned one. */
  readonly updateCommand?: string;
}

/** The Version row while the gateway answers; null when either version is unknown. */
export function versionRow(running: string | null, pinned: string | null): VersionRow | null {
  if (pinned === null) return null;
  if (running === null) {
    return {
      label: 'Gateway version unknown',
      hint: `The gateway did not report its version. This plugin is built for ${pinned}; check with ${VERSION_COMMAND}.`,
    };
  }
  const order = compareVersions(running, pinned);
  if (order === 0) {
    return { label: `Gateway ${running}`, hint: 'Matches the version this plugin is built for.' };
  }
  if (order > 0) {
    return {
      label: `Gateway ${running}`,
      hint: `Newer than the ${pinned} this plugin is built for; that is fine.`,
    };
  }
  const command = updateCommand(pinned);
  return {
    label: `Gateway ${running} is older than this plugin needs`,
    hint: `This plugin is built for ${pinned}. On the computer that runs the Paseo daemon, run ${command}. Restarting briefly affects every client of this gateway. If it still reports ${running}, another install runs it: check with ${VERSION_COMMAND} and which local-decider.`,
    updateCommand: command,
  };
}
