import { uiText } from './locale'
const names = {
  'anime-girl':uiText('动漫女孩', "Anime girl"),'ceramic-robot':uiText('陶瓷机器人', "Ceramic robot"),'elderly-man':uiText('长者', "Elder"),
  'cartoon-dog':uiText('卡通小狗', "Cartoon dog"),'ink-boy':uiText('水墨男孩', "Ink boy"),'pixel-robot':uiText('像素机器人', "Pixel robot"),'corptie':'Corptie'
}
export const roleAvatars = Object.entries(names).map(([id,name])=>({
  name, reference:'corptie-role-avatar://v1/'+id, url:id==='corptie'?'/icon.png':'/roles/'+id+'.png'
}))
const urls = new Map(roleAvatars.map(a=>[a.reference,a.url]))
export function roleAvatar(reference?:string) {
  return reference ? urls.get(reference) : undefined
}
