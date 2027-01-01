import { createContext } from 'react'

export type AssignmentTarget = { id: string; taskId: string }
export const AnswerAssignment = createContext<(target: AssignmentTarget) => void>(() => {})
