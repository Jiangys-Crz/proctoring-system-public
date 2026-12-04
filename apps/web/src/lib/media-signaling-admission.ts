import { createRequestAdmission } from './request-admission';

// Signaling holds a slot while MediaMTX calls back into the web application.
// Callbacks and connection cleanup run outside these queues.
const shared = globalThis as typeof globalThis & {
  mediaPublishOfferAdmission?: ReturnType<typeof createRequestAdmission>;
  mediaPublishAuthAdmission?: ReturnType<typeof createRequestAdmission>;
  mediaBroadcastOfferAdmission?: ReturnType<typeof createRequestAdmission>;
  mediaReadOfferAdmission?: ReturnType<typeof createRequestAdmission>;
  liveApiReadOfferAdmission?: ReturnType<typeof createRequestAdmission>;
};
export const acquireMediaPublishAuth = shared.mediaPublishAuthAdmission ??= createRequestAdmission(24, 600, 8000);
export const acquireMediaPublishOffer = shared.mediaPublishOfferAdmission ??= createRequestAdmission(24, 600, 8000);
export const acquireMediaReadOffer = shared.mediaReadOfferAdmission ??= createRequestAdmission(16, 128, 3000);
export const acquireLiveApiReadOffer = shared.liveApiReadOfferAdmission ??= createRequestAdmission(4, 32, 3000);
export const acquireMediaBroadcastOffer = shared.mediaBroadcastOfferAdmission ??= createRequestAdmission(8, 96, 3000);
