import { validateTaskInput as validateStoredTaskInput } from "./workTaskValidation.mjs";

export { validateEntityName, validateWorkInput as validateProjectInput } from "./workTaskValidation.mjs";

export function validateTaskInput(input, operation = "create") {
  return validateStoredTaskInput(input, operation, "projectId");
}
