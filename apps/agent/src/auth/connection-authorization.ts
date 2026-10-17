import { resolveApolloConnectionRole } from '@/auth/role';
import { readBearerCredentialFromRequest } from '@/auth/token';
import { accountIdFromPathSegment } from '@/accounts/identity';
import { isDeviceCredentialShaped } from '@/devices/enrollment';
import { isSessionShapedBearer } from '@/devices/desktop-authorization';

export const PC_BRIDGE_ROUTE_PREFIX = '/agents/pc-bridge';

export async function authorizeApolloConnection(
  request: Request,
  environment: Env,
): Promise<Response | undefined> {
  const requestUrl = new URL(request.url);
  const isPcBridgeRoute = requestUrl.pathname.startsWith(`${PC_BRIDGE_ROUTE_PREFIX}/`);
  const connectionRole = await resolveApolloConnectionRole(
    requestUrl,
    environment,
    request,
  );
  if (connectionRole !== null) {
    if (isPcBridgeRoute && connectionRole !== 'device') {
      return new Response('Unauthorized', { status: 401 });
    }
    return undefined;
  }

  const credential = readBearerCredentialFromRequest(request);
  // PC Bridge admits the validated shared-secret header above or an account
  // session that the DO checks. Another bearer must never downgrade to legacy.
  if (isPcBridgeRoute) {
    return credential !== null && isSessionShapedBearer(credential)
      ? undefined
      : new Response('Unauthorized', { status: 401 });
  }

  if (credential !== null && isDeviceCredentialShaped(credential)) {
    return undefined;
  }

  if (credential !== null) {
    const expectedAccountId = accountIdFromPathSegment(
      requestUrl.pathname.split('/').pop() ?? '',
    );
    if (expectedAccountId === null) {
      return new Response('Unauthorized', { status: 401 });
    }
    const registry = environment.AccountRegistry.getByName('registry');
    const isValid = await registry.verifySessionAccount({
      token: credential,
      atMilliseconds: Date.now(),
      expectedAccountId,
    });
    return isValid ? undefined : new Response('Unauthorized', { status: 401 });
  }

  return new Response('Unauthorized', { status: 401 });
}
