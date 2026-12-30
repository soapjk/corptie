export type UiLanguage = 'zh-CN' | 'en'

// Read once before loading the UI. A preference change applies on the next
// launch, keeping every window and native menu in the same language.
export let uiLanguage:UiLanguage = typeof document!=='undefined' && document.documentElement?.lang==='en' ? 'en' : 'zh-CN'
export function initializeLanguage(value:UiLanguage) { uiLanguage=value }
export function uiText<Z extends string,E extends string>(chinese:Z,english:E):Z|E {
  return uiLanguage==='en' ? english : chinese
}
