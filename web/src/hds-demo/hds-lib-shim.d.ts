/**
 * Ambient typing for the git-installed `hds-lib` package.
 * CosmaBot installs with `--ignore-scripts`, so the package may lack built
 * `js/` typings; this shim keeps `tsc -b` green while the lab/E2E resolve
 * the real module at runtime.
 */
declare module 'hds-lib' {
  export const settings: {
    setServiceInfoURL(url: string): void;
    getServiceInfoURL(): string;
  };

  export function initHDSModel(opts?: Record<string, unknown>): Promise<unknown>;

  export const pryv: {
    Connection: new (apiEndpoint: string) => {
      apiOne(method: string, params: Record<string, unknown>, resultKey?: string): Promise<unknown>;
    };
  };

  export const cmc: {
    acceptInvite(
      conn: unknown,
      capabilityUrl: string,
      opts: {scopeStreamId: string; waitForCompletion?: boolean},
    ): Promise<{
      acceptEventId: string;
      dataGrantAccessId: string | null;
      counterparty?: {username?: string | null};
    }>;
    waitForAccept(
      conn: unknown,
      opts: {fromUsername: string; appCode?: string; timeoutMs?: number},
    ): Promise<{
      grantedAccessApiEndpoint: string | null;
      counterparty?: {username?: string | null};
    }>;
    revokeAcceptance(
      conn: unknown,
      params: {scopeStreamId: string; accessId: string; waitForCompletion?: boolean},
    ): Promise<{status?: string}>;
    appScope(appCode: string): string;
  };

  export const cmcFormSpec: {
    saveFormSpec(conn: unknown, scopeStreamId: string, formSpec: unknown): Promise<unknown>;
    createInviteWithFormSpec(
      conn: unknown,
      params: Record<string, unknown>,
    ): Promise<{inviteEventId: string; capabilityUrl: string}>;
    readOfferWithFormSpec(
      capabilityUrl: string,
    ): Promise<{content: unknown; hdsFormSpec: unknown}>;
    deriveCmcPermissions(formSpec: unknown): unknown[];
  };

  export const cmcAppScope: {
    ensureAppScope(conn: unknown, appCode: string, subPath?: string): Promise<string>;
  };
}
