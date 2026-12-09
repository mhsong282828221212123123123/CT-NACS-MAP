import { Buffer } from 'node:buffer';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { TeslaFleetApi } from 'tesla-fleet-api';

export function createSignedRouteVehicle(session, privatePem, publicPem, vin) {
  const privateKey = createPrivateKey(privatePem);
  const expectedPublicKey = createPublicKey(publicPem).export({ type: 'spki', format: 'der' });
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const { crv, d } = privateKey.export({ format: 'jwk' });
  if (crv !== 'P-256' || !d || !publicKey.equals(expectedPublicKey)) {
    throw new Error('Tesla 차량 명령 키가 등록된 공개 키와 일치하지 않습니다.');
  }

  const client = new TeslaFleetApi({
    accessToken: session.accessToken,
    server: session.apiBase,
    timeout: 12000,
    fetch: (url, init) => fetch(url, init),
  });
  return client.vehicles.createSigned(vin, Buffer.from(d, 'base64url'));
}
