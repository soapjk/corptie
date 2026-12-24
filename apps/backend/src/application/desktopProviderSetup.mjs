// The desktop transport never receives profile paths, credentials or login IDs.
export function desktopProviderSetup(setup) {
  const providerId = "codex-app-server";
  const account = input => setup.accountOperation(providerId, input);
  let loginId;
  return async ({ action, accountId }) => {
    let accounts, url;
    if (action === "login") {
      const result = await account({ action, accountId });
      loginId = result.flow.id;
      url = result.flow.authUrl;
      accounts = result.accounts;
    } else if (action === "cancelLogin" && loginId) {
      accounts = (await account({ action, loginId })).accounts;
      loginId = undefined;
    } else if (action === "account" && loginId) {
      const result = await account({ action: "loginStatus", loginId });
      accounts = result.accounts;
      if (result.flow.state !== "pending") {
        loginId = undefined;
        if (result.flow.state !== "completed" || !result.accountId) throw new Error("CODEX_LOGIN_FAILED");
        accountId = result.accountId;
      }
    } else if (action !== "account" && action !== "select") throw new Error("INVALID_INPUT");
    if (accountId && action !== "login") {
      await setup.saveSettings(null, { prepare: () => ({
        providers: [{ providerId, enabled: true, accountId }]
      }) });
      if (!setup.state.completed) await setup.complete();
      accounts = undefined;
    }
    accounts ??= await account();
    return { url, enabled: setup.isEnabled(providerId), pending: Boolean(loginId),
      accounts: accounts.accounts.filter(a => a.canSelect || a.canReauthorize).map(a => ({
        id: a.id, name: a.accountLabel, ready: a.canSelect, current: a.isDefault, canLogin: a.canReauthorize
      })) };
  };
}
