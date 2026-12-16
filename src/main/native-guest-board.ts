import { randomUUID } from "node:crypto";

export interface GuestBoardScope {
  origin: string;
  instanceId: string;
  addonVersion: string;
}

export interface GuestBoardSession {
  hostId: string;
  origin: string;
  instanceId: string;
  username: string;
  token: string;
}

export function readGuestRegistration(raw: unknown): GuestBoardScope | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { origin, instanceId, addonVersion } = raw as Partial<GuestBoardScope>;
  if (Object.keys(raw).length !== 3 || typeof origin !== "string" || origin.length > 300
    || typeof instanceId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(instanceId)
    || typeof addonVersion !== "string" || addonVersion.length > 64
    || !/^\d+\.\d+\.\d+([+-][0-9a-zA-Z.+-]+)?$/.test(addonVersion)) return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin) return null;
  } catch { return null; }
  return { origin, instanceId, addonVersion };
}

interface GuestMount {
  frame: string;
  session: GuestBoardSession;
  valid: () => boolean;
}

// A preparation stays in main. The shell gets a one-use nonce for its own
// frame and completed session, never a general grant for a host or view.
export class GuestNativeBoardAccess {
  private revision = 0;
  private pending: (GuestMount & { grant: string; expiresAt: number }) | null = null;
  private mounted: GuestMount | null = null;
  private readonly scope: GuestBoardScope | null;
  private readonly bind: (session: GuestBoardSession) => (() => boolean) | null;

  constructor(scope: GuestBoardScope | null, bind: (session: GuestBoardSession) => (() => boolean) | null) {
    this.scope = scope;
    this.bind = bind;
  }

  beginPreparation(): number {
    this.pending = null;
    return ++this.revision;
  }

  prepare(revision: number, frame: string, session: GuestBoardSession): string | undefined {
    if (revision !== this.revision || !this.scope || session.origin !== this.scope.origin
      || session.instanceId !== this.scope.instanceId) return;
    const valid = this.bind(session);
    if (!valid) return;
    const grant = randomUUID();
    this.pending = { frame, session: { ...session }, valid, grant, expiresAt: Date.now() + 30_000 };
    return grant;
  }

  mount(frame: string, hostId: string, grant: unknown): boolean {
    const pending = this.pending;
    this.clear();
    if (!pending || pending.frame !== frame || pending.session.hostId !== hostId || pending.grant !== grant
      || pending.expiresAt <= Date.now() || !pending.valid()) return false;
    this.mounted = pending;
    return true;
  }

  attached(frame: string): GuestBoardSession | null {
    const active = this.mounted;
    return active?.frame === frame ? active.session : null;
  }

  current(frame: string): GuestBoardSession | null {
    const active = this.mounted;
    return active?.frame === frame && active.valid() ? active.session : null;
  }

  clear(): void {
    this.beginPreparation();
    this.mounted = null;
  }
}
