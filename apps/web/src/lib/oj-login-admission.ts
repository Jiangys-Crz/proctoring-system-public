import { createRequestAdmission } from './request-admission';

const state = globalThis as typeof globalThis & { ojLoginAdmission?: ReturnType<typeof createRequestAdmission> };
export const acquireOjLoginSlot = state.ojLoginAdmission ??= createRequestAdmission(4, 128, 30_000);
