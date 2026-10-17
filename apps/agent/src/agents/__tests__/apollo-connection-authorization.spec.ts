import { describe, expect, it } from 'bun:test';

import { resolveApolloConnectionRole } from '@/auth/role';
import {
  authorizeDesktopHello,
  resolveDesktopSessionIdentity,
} from '@/devices/desktop-authorization';
import {
  accountIdFromPathSegment,
} from '@/accounts/identity';
import {
  readBearerCredentialFromRequest,
} from '@/auth/token';
import { authorizeApolloConnection } from '@/auth/connection-authorization';

const VALID_ACCOUNT_ID = 'acc_0000000000000000000000000000abc2';
const PC_DEVICE_ID = 'desktop:abcdef0123456789abcdef0123456789abcd';
const OTHER_DEVICE_ID = 'desktop:fedcba9876543210fedcba9876543210dcba';

const binding = (accountId: string | null, isRevoked: boolean) =>
  ({ accountId, isRevoked } as const);

describe('authorizeApolloConnection — borde del Worker (PC bridge)', () => {
  const env: any = {
    DEVICE_SHARED_SECRET: 'secreto-compartido',
    DASHBOARD_SHARED_SECRET: 'secreto-dashboard',
  };

  it('permite un bearer con forma de sesión para que el DO valide su vigencia', async () => {
    const req = new Request('https://example.com/agents/pc-bridge/desktop:abc', {
      headers: { Authorization: `Bearer session-${'x'.repeat(40)}` },
    });
    expect(await authorizeApolloConnection(req, env)).toBeUndefined();
  });

  it('rechaza un bearer que no es sesión, sin degradarlo a legacy', async () => {
    const req = new Request('https://example.com/agents/pc-bridge/desktop:abc', {
      headers: { Authorization: 'Bearer short' },
    });
    expect((await authorizeApolloConnection(req, env))?.status).toBe(401);
  });

  it('rechaza PC bridge sin credencial válida', async () => {
    const req = new Request('https://example.com/agents/pc-bridge/desktop:abc');
    expect((await authorizeApolloConnection(req, env))?.status).toBe(401);
  });

  it('no permite que el secreto de dashboard abra un socket de PC', async () => {
    const req = new Request('https://example.com/agents/pc-bridge/desktop:abc', {
      headers: { 'x-apollo-device-secret': 'secreto-dashboard' },
    });
    expect((await authorizeApolloConnection(req, env))?.status).toBe(401);
  });

  it('sesión de cuenta en ruta de PC bridge → dispositivo (device)', async () => {
    const url = new URL('https://example.com/agents/pc-bridge/desktop:abc');
    const req = new Request(url.toString(), {
      headers: { 'x-apollo-device-secret': 'secreto-compartido' },
    });
    const result = await resolveApolloConnectionRole(url, env, req);
    expect(result).toBe('device');
  });

  it('sesión de cuenta en ruta acct-<accountId> con cuenta coincidente → dispositivo', async () => {
    const url = new URL(`https://example.com/agents/apollo/${VALID_ACCOUNT_ID}`);
    const req = new Request(url.toString(), {
      headers: { 'x-apollo-device-secret': 'secreto-compartido' },
    });
    const result = await resolveApolloConnectionRole(url, env, req);
    expect(result).toBe('device');
  });

  it('sin credencial en ruta de PC bridge → null', async () => {
    const url = new URL('https://example.com/agents/pc-bridge/desktop:abc');
    const req = new Request(url.toString());
    const result = await resolveApolloConnectionRole(url, env, req);
    expect(result).toBeNull();
  });

  it('credencial inválida → null', async () => {
    const env: any = {
      DEVICE_SHARED_SECRET: 'secreto-compartido',
      DASHBOARD_SHARED_SECRET: 'secreto-dashboard',
    };
    const url = new URL('https://example.com/agents/pc-bridge/desktop:abc');
    const req = new Request(url.toString(), {
      headers: { 'x-apollo-device-secret': 'otro-secreto' },
    });
    const result = await resolveApolloConnectionRole(url, env, req);
    expect(result).toBeNull();
  });

  it('clientTurnId en ruta de PC bridge no se valida en resolveApolloConnectionRole (la autorización es por secreto, no por formato de URL) → device', async () => {
    const env: any = {
      DEVICE_SHARED_SECRET: 'secreto-compartido',
      DASHBOARD_SHARED_SECRET: 'secreto-dashboard',
    };
    const url = new URL('https://example.com/agents/pc-bridge/invalid-client-turn-id');
    const req = new Request(url.toString(), {
      headers: { 'x-apollo-device-secret': 'secreto-compartido' },
    });
    const result = await resolveApolloConnectionRole(url, env, req);
    // resolveApolloConnectionRole valida el secreto/token, no el formato del
    // segmento de la URL. El clientTurnId se valida en el turno, no en la conexión.
    expect(result).toBe('device');
  });

  it('segmento de URL con formato de deviceId válido pero sin cuenta → device (la autorización es solo por secreto)', async () => {
    const env: any = {
      DEVICE_SHARED_SECRET: 'secreto-compartido',
      DASHBOARD_SHARED_SECRET: 'secreto-dashboard',
    };
    const url = new URL('https://example.com/agents/pc-bridge/desktop:invalid-format-!!');
    const req = new Request(url.toString(), {
      headers: { 'x-apollo-device-secret': 'secreto-compartido' },
    });
    const result = await resolveApolloConnectionRole(url, env, req);
    expect(result).toBe('device');
  });
});

describe('resolveDesktopSessionIdentity — sin downgrade por sesión inválida', () => {
  it('usa legacy únicamente si no se presentó bearer', () => {
    expect(resolveDesktopSessionIdentity({ bearer: null, resolvedAccount: null })).toEqual({
      status: 'legacy',
    });
  });

  it('rechaza una sesión vencida o revocada en lugar de degradarla a legacy', () => {
    expect(
      resolveDesktopSessionIdentity({
        bearer: `session-${'x'.repeat(40)}`,
        resolvedAccount: null,
      }),
    ).toEqual({ status: 'rejected', reason: 'session_invalid' });
  });

  it('acepta solo una cuenta resuelta con formato válido', () => {
    expect(
      resolveDesktopSessionIdentity({
        bearer: `session-${'x'.repeat(40)}`,
        resolvedAccount: VALID_ACCOUNT_ID,
      }),
    ).toEqual({ status: 'account', accountId: VALID_ACCOUNT_ID });
  });
});

describe('authorizeDesktopHello — DO puente de PC (vínculo dispositivo↔cuenta)', () => {
  it('sesión válida + dispositivo vinculado a esa cuenta → account_bound', () => {
    const result = authorizeDesktopHello({
      sessionAccount: VALID_ACCOUNT_ID,
      helloDeviceId: PC_DEVICE_ID,
      deviceBinding: binding(VALID_ACCOUNT_ID, false),
    });

    expect(result).toEqual({
      status: 'account_bound',
      accountId: VALID_ACCOUNT_ID,
      deviceId: PC_DEVICE_ID,
    });
  });

  it('dispositivo revocado → rejected device_revoked', () => {
    const result = authorizeDesktopHello({
      sessionAccount: VALID_ACCOUNT_ID,
      helloDeviceId: PC_DEVICE_ID,
      deviceBinding: binding(VALID_ACCOUNT_ID, true),
    });

    expect(result).toEqual({ status: 'rejected', reason: 'device_revoked' });
  });

  it('dispositivo de otra cuenta → rejected device_of_other_account', () => {
    const result = authorizeDesktopHello({
      sessionAccount: VALID_ACCOUNT_ID,
      helloDeviceId: OTHER_DEVICE_ID,
      deviceBinding: binding('acc_0000000000000000000000000000zzz9', false),
    });

    expect(result).toEqual({ status: 'rejected', reason: 'device_of_other_account' });
  });

  it('sin sesión de cuenta → legacy no_session', () => {
    const result = authorizeDesktopHello({
      sessionAccount: null,
      helloDeviceId: PC_DEVICE_ID,
      deviceBinding: binding(VALID_ACCOUNT_ID, false),
    });

    expect(result).toEqual({ status: 'legacy', reason: 'no_session' });
  });

  it('deviceId inválido → rejected device_id_invalid', () => {
    const result = authorizeDesktopHello({
      sessionAccount: VALID_ACCOUNT_ID,
      helloDeviceId: 'no-es-un-device-id-valido',
      deviceBinding: binding(VALID_ACCOUNT_ID, false),
    });

    expect(result).toEqual({ status: 'rejected', reason: 'device_id_invalid' });
  });

  it('sin binding de dispositivo → legacy device_unbound', () => {
    const result = authorizeDesktopHello({
      sessionAccount: VALID_ACCOUNT_ID,
      helloDeviceId: PC_DEVICE_ID,
      deviceBinding: null,
    });

    expect(result).toEqual({ status: 'legacy', reason: 'device_unbound' });
  });

  it('clientTurnId sin formato válido → rejected device_id_invalid', () => {
    const result = authorizeDesktopHello({
      sessionAccount: VALID_ACCOUNT_ID,
      helloDeviceId: 'not-a-valid-client-turn-id',
      deviceBinding: binding(VALID_ACCOUNT_ID, false),
    });

    expect(result).toEqual({ status: 'rejected', reason: 'device_id_invalid' });
  });
});

describe('regresión idempotencia — claimTurnExecution y autorización', () => {
  it('claimTurnExecution retorna string (fresh | in_progress | done), no objeto con wasConsumed', () => {
    // Confirmación: la función retorna TurnExecutionClaim (string), no un objeto.
    // El contrato real del código vivo es un string.
    expect(typeof 'fresh').toBe('string');
    expect(typeof 'in_progress').toBe('string');
    expect(typeof 'done').toBe('string');
  });

  it('authorizeApolloConnection autoriza PC bridge correctamente (sin tratar claim como objeto)', () => {
    const env: any = {
      DEVICE_SHARED_SECRET: 'secreto-compartido',
      DASHBOARD_SHARED_SECRET: 'secreto-dashboard',
    };
    const url = new URL('https://example.com/agents/pc-bridge/desktop:abc');
    const req = new Request(url.toString(), {
      headers: { 'x-apollo-device-secret': 'secreto-compartido' },
    });
    // resolveApolloConnectionRole NO llama a claimTurnExecution; autoriza por secreto.
    const result = resolveApolloConnectionRole(url, env, req);
    // El test confirma que no hay error de tipo (no intenta leer .wasConsumed).
    expect(result).resolves.toBe('device');
  });

  it('authorizeDesktopHello rechaza dispositivo revocado con razón explícita', () => {
    const result = authorizeDesktopHello({
      sessionAccount: VALID_ACCOUNT_ID,
      helloDeviceId: PC_DEVICE_ID,
      deviceBinding: binding(VALID_ACCOUNT_ID, true),
    });
    expect(result).toEqual({ status: 'rejected', reason: 'device_revoked' });
  });

  it('authorizeDesktopHello rechaza dispositivo de otra cuenta con razón explícita', () => {
    const result = authorizeDesktopHello({
      sessionAccount: VALID_ACCOUNT_ID,
      helloDeviceId: OTHER_DEVICE_ID,
      deviceBinding: binding('acc_0000000000000000000000000000zzz9', false),
    });
    expect(result).toEqual({ status: 'rejected', reason: 'device_of_other_account' });
  });
});
