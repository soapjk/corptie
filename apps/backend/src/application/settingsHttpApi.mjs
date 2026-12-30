import { resolve } from "node:path";

export function handleSettingsReadHttpRequest({ request, response, url, store, developmentPreview, dataRootMigrationCoordinator, sendJson }) {
  if (request.method === "GET" && url.pathname === "/settings") {
    sendJson(response, 200, {
      ...store.settings(),
      developmentPreview,
      dataRootMigration: dataRootMigrationCoordinator.status()
    });
    return true;
  }

  if (request.method === "GET" && url.pathname === "/data-root-migrations/current") {
    sendJson(response, 200, { operation: dataRootMigrationCoordinator.status() });
    return true;
  }

  return false;
}

export function handleSettingsUpdateHttpRequest({
  request, response, url, store, dataRootMigrationCoordinator,
  onSettingsSaved, readJson, sendJson, errorStatus
}) {
  if (request.method === "PATCH" && url.pathname === "/settings") {
    readJson(request)
      .then(async (input) => {
        const before = store.settings();
        if (Object.hasOwn(input, "newSessionDefaults")) {
          throw Object.assign(new Error("Use the device-bound session defaults endpoint."),
            { code: "INVALID_SETTINGS_FIELD", statusCode: 400 });
        }
        if (Object.hasOwn(input, "dataRoot")
          && (typeof input.dataRoot !== "string" || !input.dataRoot.trim())) {
          const error = new TypeError("Data Root must be a non-empty absolute path.");
          error.code = "DATA_ROOT_INVALID";
          throw error;
        }
        const requestedDataRoot = typeof input.dataRoot === "string" ? input.dataRoot.trim() : null;
        if (Object.hasOwn(input, "expectedSourceDataRoot")
          && (typeof input.expectedSourceDataRoot !== "string" || !input.expectedSourceDataRoot.trim())) {
          const error = new TypeError("Expected source Data Root must be a non-empty absolute path.");
          error.code = "DATA_ROOT_INVALID";
          throw error;
        }
        const expectedSourceDataRoot = typeof input.expectedSourceDataRoot === "string"
          ? input.expectedSourceDataRoot.trim()
          : null;
        const activeDataRoot = store.settings().dataRoot;
        const dataRootChangeRequested = requestedDataRoot
          && resolve(requestedDataRoot) !== resolve(activeDataRoot);
        if (dataRootChangeRequested && dataRootMigrationCoordinator.requiresNativeSelection) {
          // The desktop IPC also verifies the native selection and private NTFS
          // directory. A settings request cannot supply those proofs.
          throw Object.assign(new Error("Choose the data folder in the Windows desktop app."), {
            code: "DATA_ROOT_LOCAL_REQUIRED", statusCode: 403
          });
        }
        if (dataRootChangeRequested && expectedSourceDataRoot
          && resolve(expectedSourceDataRoot) !== resolve(activeDataRoot)) {
          const error = new Error("The active Data Root changed after the settings form was loaded. Reload settings before migrating.");
          error.code = "DATA_ROOT_SOURCE_CHANGED";
          error.statusCode = 409;
          error.details = { activeDataRoot };
          throw error;
        }
        const { expectedSourceDataRoot: _expectedSourceDataRoot, ...settingsInput } = input;
        const settingsPatch = { ...settingsInput, dataRoot: activeDataRoot };
        const settings = await store.updateSettings(settingsPatch);
        await onSettingsSaved(before, settings);
        const operation = dataRootChangeRequested
          ? await dataRootMigrationCoordinator.migrate(requestedDataRoot)
          : null;
        return {
          ...settings,
          dataRootMigration: operation ?? dataRootMigrationCoordinator.status()
        };
      })
      .then((settings) => {
        sendJson(response, 200, settings);
      })
      .catch((error) => {
        sendJson(response, errorStatus(error, 400), {
          error: error.message,
          code: error.code ?? "SETTINGS_UPDATE_FAILED",
          details: error.details ?? null,
          operation: dataRootMigrationCoordinator.status()
        });
      });
    return true;
  }

  return false;
}
