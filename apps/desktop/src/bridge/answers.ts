import type { Answers, Interaction } from './api'

export function validAnswers(input: Interaction, answers: Answers) {
  return Object.keys(answers).length === input.questions.length && input.questions.every(q => {
    const values = answers[q.id]
    if (!Object.hasOwn(answers, q.id) || !Array.isArray(values) || values.length > 12 ||
      new Set(values).size !== values.length || (!values.length && q.required !== false)) return false
    if (values.length > 1 && (!q.options || q.selectionMode !== 'multiple')) return false
    return values.every(s => s.trim() && s.length <= 4000 &&
      (!q.options || q.isOther || q.options.some(o => o.label === s)))
  })
}
