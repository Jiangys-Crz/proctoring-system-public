import { consumeRateLimit } from './upload-security';
import { consumeGlobalLoginAttempt } from './login-attempts';

/** Public device labels are forgeable; cap the shared budget before allocating
 * per-device buckets. Do not group unrelated students behind a campus NAT. */
export async function consumeInitialPairingAttempt(deviceId: string) {
  await consumeGlobalLoginAttempt('pairing:initial:global');
  await consumeRateLimit(`pairing:initial:device:${deviceId}`, 10);
}
