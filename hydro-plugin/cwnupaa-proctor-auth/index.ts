import { timingSafeEqual } from 'node:crypto';
import { Context, ForbiddenError, Handler, Schema, Service, SystemModel } from 'hydrooj';
import { DEFAULT_API_KEY, PROCTOR_API_KEY_SETTING, resolveProctorApiKey } from './config';
import { registerProctorSystemSettings } from './settings';
import { registerBrowserContest } from './browser-contest';

export { registerProctorSystemSettings } from './settings';

export default class CwnupaaProctorAuthService extends Service {
    static Config = Schema.object({
        apiKey: Schema.string().description('Legacy fallback when the system API-Key has not been stored').role('password').default(DEFAULT_API_KEY),
    });

    readonly authorizeServiceRequest: (handler: Handler) => void;

    constructor(ctx: Context, config: ReturnType<typeof CwnupaaProctorAuthService.Config>) {
        super(ctx, 'cwnupaa.proctorAuth');
        registerProctorSystemSettings(ctx);

        this.authorizeServiceRequest = (handler) => {
            const expected = resolveProctorApiKey(SystemModel.get(PROCTOR_API_KEY_SETTING), config.apiKey);
            if (!expected || expected === DEFAULT_API_KEY) throw new ForbiddenError('Hydro proctor API key is not configured.');
            const supplied = handler.request.headers['x-proctor-api-key'];
            if (typeof supplied !== 'string') throw new ForbiddenError('invalid proctor api key');
            const left = Buffer.from(supplied), right = Buffer.from(expected);
            if (left.length !== right.length || !timingSafeEqual(left, right)) throw new ForbiddenError('invalid proctor api key');
        };

        registerBrowserContest(ctx, this.authorizeServiceRequest);
    }
}
