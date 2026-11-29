export const PROCTOR_PLUGIN_VERSION = '0.5.0';
export const PROCTOR_API_KEY_SETTING = 'cwnupaaProctor.apiKey';
export const DEFAULT_API_KEY = 'PLEASE_SET_HYDRO_PROCTOR_API_KEY';

export function resolveProctorApiKey(value: unknown, fallback: string) {
    return typeof value === 'string' ? value : fallback;
}
