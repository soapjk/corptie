export const sounds = {default:'系统默认',message:'消息',mail:'邮件',reminder:'提醒',sms:'短信',off:'关闭'} as const
export type CompletionSound = keyof typeof sounds
export type SoundChoice = {selected:CompletionSound;enabled:boolean}
