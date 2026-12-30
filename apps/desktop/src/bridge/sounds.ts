import { uiText } from './locale'
export const sounds = {default:uiText('系统默认', "System default"),message:uiText('消息', "Message"),mail:uiText('邮件', "Mail"),reminder:uiText('提醒', "Reminder"),sms:uiText('短信', "Text message"),off:uiText('关闭', "Off")} as const
export type CompletionSound = keyof typeof sounds
export type SoundChoice = {selected:CompletionSound;enabled:boolean}
