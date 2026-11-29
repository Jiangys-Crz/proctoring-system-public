import { timingSafeEqual } from 'node:crypto';
import { Context, ForbiddenError, Handler, Schema, Service, SystemModel } from 'hydrooj';
import { DEFAULT_API_KEY, PROCTOR_API_KEY_SETTING, PROCTOR_PLUGIN_VERSION, resolveProctorApiKey } from './config';
import { registerProctorSystemSettings } from './settings';
import { registerBrowserContest } from './browser-contest';
import { registerReactionContest } from './reaction-contest';
import { registerBoardContest } from './board-contest';

export { registerProctorSystemSettings } from './settings';

export default class CwnupaaProctorAuthService extends Service {
    static Config = Schema.object({
        apiKey: Schema.string().description('Legacy fallback when the system API-Key has not been stored').role('password').default(DEFAULT_API_KEY),
    });

    constructor(ctx: Context, config: ReturnType<typeof CwnupaaProctorAuthService.Config>) {
        super(ctx, 'cwnupaa.proctorAuth');
        registerProctorSystemSettings(ctx);

        const authorize = (handler: Handler) => {
            const expected = resolveProctorApiKey(SystemModel.get(PROCTOR_API_KEY_SETTING), config.apiKey);
            if (!expected || expected === DEFAULT_API_KEY) throw new ForbiddenError('Hydro proctor API key is not configured.');
            const supplied = handler.request.headers['x-proctor-api-key'];
            if (typeof supplied !== 'string') throw new ForbiddenError('invalid proctor api key');
            const left = Buffer.from(supplied), right = Buffer.from(expected);
            if (left.length !== right.length || !timingSafeEqual(left, right)) throw new ForbiddenError('invalid proctor api key');
        };

        class ProctorConfigCheckHandler extends Handler {
            noCheckPermView = true;

            async post() {
                authorize(this);
                this.response.body = { ok: true, data: { authMode: 'api-key', pluginVersion: PROCTOR_PLUGIN_VERSION, configured: true } };
            }
        }

        ctx.Route('cwnupaa_proctor_config_check', '/api/proctor/config-check', ProctorConfigCheckHandler);
        const ReactionContestHandler = registerReactionContest(ctx, authorize);
        const BoardContestHandler = registerBoardContest(ctx, authorize);
        registerBrowserContest(ctx, authorize, handler => handler instanceof ReactionContestHandler || handler instanceof BoardContestHandler);
    }
}
