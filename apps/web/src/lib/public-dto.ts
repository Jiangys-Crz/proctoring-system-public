/** Plain DTO copies only: Date/Decimal and other explicitly serialized values remain intact. */
function mapPublicValue<T>(value: T, sensitive: (key: string) => boolean): T {
  if (Array.isArray(value)) return value.map(item => mapPublicValue(item, sensitive)) as T;
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (sensitive(key)) continue;
    const item = mapPublicValue((value as Record<string, unknown>)[key], sensitive);
    // JSON can contain "__proto__" as an ordinary own property.
    if (key === '__proto__') {
      Object.defineProperty(result, key, { value: item, writable: true, enumerable: true, configurable: true });
    } else {
      result[key] = item;
    }
  }
  return result as T;
}

export const PUBLIC_USER_SELECT = {
  id: true, username: true, nickname: true, realName: true, numberId: true,
  school: true, email: true, role: true, status: true,
} as const;

const privateStoredFields = new Set([
  'externalBoardApiKey', 'novaJudgeApiKey', 'hydroBrowserApiKey', 'hydroBrowserEventFeedApiKey',
  'monitoringAlertState', 'apiKeyCiphertext', 'keyCiphertext', 'apiKeyHash', 'keyHash', 'readKeyHash',
]);

function isStoredCredential(key: string) {
  return privateStoredFields.has(key) || /^passwordHash$|tokenHash$/i.test(key);
}

/** Safe default for public candidates, examinations and nested administrative actors. */
export function publicDto<T>(value: T): T {
  return mapPublicValue(value, key => isStoredCredential(key) || /(?:secret|credentialTicket)$/i.test(key)
    || /^(?:password|apiKey|secretAccessKey|privateKey|desktopSessionToken|miniProgramSessionToken|loginIp|loginIpBoundAt|loginIpReleasedAt|desktopLoginIp)$/i.test(key));
}

/** Response-wide safety net. Authorized token/password/config issuance remains explicit. */
export function stripCredentialHashes<T>(value: T): T {
  return mapPublicValue(value, isStoredCredential);
}
