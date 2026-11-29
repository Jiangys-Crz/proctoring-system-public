import { Context, SettingModel } from 'hydrooj';
import { PROCTOR_API_KEY_SETTING } from './config';

const FAMILY = 'setting_cwnupaa_proctor';

export function registerProctorSystemSettings(ctx: Context) {
    ctx.i18n.load('zh', { [FAMILY]: '考试监考平台' });
    ctx.i18n.load('en', { [FAMILY]: 'Exam Proctoring Platform' });
    ctx.effect(() => SettingModel.SystemSetting(SettingModel.Setting(
        FAMILY, PROCTOR_API_KEY_SETTING, '', 'password', 'API-Key',
        '与监考后台对应 HydroOJ 浏览器考试填写的 API-Key 一致。留空保留原值。',
        SettingModel.FLAG_SECRET,
    )));
}
