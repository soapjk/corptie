import { safeTreeOperations } from "../runtime/system/files.mjs";
import { contractError } from "./receiptContracts.mjs";

export function loadNativeSafeDeletion() {
  try { return safeTreeOperations(); }
  catch (cause) {
    const error = contractError("RUN_NATIVE_SAFETY_UNAVAILABLE", "The native directory safety module is unavailable.");
    error.cause = cause;
    throw error;
  }
}
