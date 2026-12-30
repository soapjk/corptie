const names = {
  'anime-girl':'动漫女孩','ceramic-robot':'陶瓷机器人','elderly-man':'长者',
  'cartoon-dog':'卡通小狗','ink-boy':'水墨男孩','pixel-robot':'像素机器人','corptie':'Corptie'
}
export const roleAvatars = Object.entries(names).map(([id,name])=>({
  name, reference:'corptie-role-avatar://v1/'+id, url:id==='corptie'?'/icon.png':'/roles/'+id+'.png'
}))
const urls = new Map(roleAvatars.map(a=>[a.reference,a.url]))
export function roleAvatar(reference?:string) {
  return reference ? urls.get(reference) : undefined
}
