// Shared by the settings page and API to detect a stale page/server pairing.
export const HYDRO_SETTINGS_VERSION = '2026.10.08.2';
export type HydroConnectionSettings = { baseUrl: string; apiKey: string; problemDomainId: string };
