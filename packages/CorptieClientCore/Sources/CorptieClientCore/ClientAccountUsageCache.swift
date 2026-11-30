/// Main-actor display projection. One instance belongs to one authenticated client.
@MainActor
public final class ClientAccountUsageCache {
    public init() {}

    private var accountUsageByProviderModel: [Key: ClientSessionUsage.Account] = [:]
    private var accountUsageKeyOrder: [Key] = []
    private static let accountUsageCacheCapacity = 24

    private func cacheAccount(_ account: ClientSessionUsage.Account, for key: Key) {
        accountUsageByProviderModel[key] = account
        accountUsageKeyOrder.removeAll { $0 == key }
        accountUsageKeyOrder.append(key)
        while accountUsageKeyOrder.count > Self.accountUsageCacheCapacity {
            accountUsageByProviderModel.removeValue(forKey: accountUsageKeyOrder.removeFirst())
        }
    }

    private struct Key: Hashable {
        let accountScope: String?
        let sessionID: String?
        let provider: String
        let model: String?
    }

    private func accountKey(_ usage: ClientSessionUsage) -> Key? {
        guard let provider = usage.route?.providerId ?? usage.account?.provider else { return nil }
        let scope = usage.account?.accountScope
        return Key(accountScope: scope, sessionID: scope == nil ? usage.sessionId : nil,
                   provider: provider, model: usage.route?.modelId ?? usage.account?.model)
    }
    /// A direct usage read is authoritative. Resident timeline snapshots may
    /// carry older account data, so they only seed an empty shared cache.
    public func project(_ incoming: ClientSessionUsage?, authoritative: Bool = false) -> ClientSessionUsage? {
        guard let incoming else { return nil }
        guard let key = accountKey(incoming) else { return incoming }
        let matchingAccount: ClientSessionUsage.Account?
        if let route = incoming.route, let account = incoming.account,
           account.provider != route.providerId || account.model != route.modelId {
            matchingAccount = nil
        } else {
            matchingAccount = incoming.account
        }
        if let account = matchingAccount,
           (authoritative && incoming.accountFresh != false)
            || (account.available == true && accountUsageByProviderModel[key] == nil) {
            cacheAccount(account, for: key)
        }
        let sharedAccount = accountUsageByProviderModel[key] ?? matchingAccount
        return ClientSessionUsage(
            schemaVersion: incoming.schemaVersion, sessionId: incoming.sessionId,
            route: incoming.route,
            context: incoming.context, account: sharedAccount, accountFresh: incoming.accountFresh)
    }
}
