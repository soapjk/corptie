import { uiText } from './locale'
export const roleName = /^[\p{Script=Han}a-zA-Z_-][\p{Script=Han}a-zA-Z0-9_-]{0,99}$/u
export const roleNameHint = uiText('仅限中文、英文、数字、短横线和下划线。不能用数字开头或包含空格，最多 100 个字符。', "Use up to 100 Chinese or English letters, digits, hyphens or underscores. No spaces or leading digit.")
