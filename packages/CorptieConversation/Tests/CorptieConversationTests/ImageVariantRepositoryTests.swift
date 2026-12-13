import Foundation
import Testing
import CorptieClientCore
@testable import CorptieConversation

@MainActor struct ImageVariantRepositoryTests {
    @Test func reopeningProtectedOriginalReauthorizesEvenWhenBytesWerePreviouslyLoaded() async throws {
        let repository = ConversationImageRepository()
        let hash = String(repeating: "a", count: 64)
        let pin = ClientMessageImageResource.Pin(referenceId: "artifact_reference:one", artifactId: "artifact:one", version: 3, contentHash: hash)
        let managed = ClientMessageImageResource(sessionID: "logical:one", sourceItemID: "m", source: .managed(path: "same"), pin: pin)
        let other = ClientMessageImageResource(sessionID: "logical:one", sourceItemID: "m", source: .managed(path: "same"),
            pin: ClientMessageImageResource.Pin(referenceId: "artifact_reference:other", artifactId: "artifact:one", version: 3, contentHash: hash))
        #expect(ConversationImageRepository.key(managed) != ConversationImageRepository.key(other))
        #expect(managed.withVariant(.preview).pin == pin)
        let linked = ClientMessageImageResource(sessionID: "logical:one", sourceItemID: "m",
            source: .messageReference(destination: "artifact:one?version=3&hash=\(hash)"))
        let historical = ClientMessageImageResource(sessionID: "logical:one", sourceItemID: "m",
            source: .managed(path: "chat-resources/images/references/legacy-pin"))
        for resource in [managed, linked, historical].flatMap({ [$0, $0.withVariant(.preview)] }) {
            let counter = ImageFetchCounter()
            _ = try await repository.data(resource, fetch: { _ in await counter.increment(); return Data([1, 2, 3]) })
            await #expect(throws: (any Error).self) {
                try await repository.data(resource, fetch: { _ in
                    await counter.increment()
                    throw ClientServiceFailure(statusCode: 403, code: "ACCESS_REVOKED")
                })
            }
            #expect(await counter.value == 2)
        }
    }

    @Test func previewsDoNotReadOriginalCacheAndOriginalRequestsCoalesce() async throws {
        let repository = ConversationImageRepository()
        let resource = ClientMessageImageResource(sessionID: "s", sourceItemID: "m", source: .managed(path: "owned"))
        let counter = ImageFetchCounter()
        let fetch: ConversationImageRepository.Fetch = { _ in
            await counter.increment()
            try await Task.sleep(for: .milliseconds(100))
            return Data([1,2,3])
        }
        #expect(await counter.value == 0)
        _ = try await repository.data(resource.withVariant(.preview), fetch: fetch)
        #expect(await counter.value == 1)
        async let first = repository.data(resource, fetch: fetch)
        async let second = repository.data(resource, fetch: fetch)
        let results = try await (first, second)
        #expect(results.0 == results.1)
        #expect(await counter.value == 2)
        _ = try await repository.data(resource, fetch: fetch)
        #expect(await counter.value == 2)
        #expect(ConversationImageRepository.key(resource) != ConversationImageRepository.key(resource.withVariant(.preview)))
    }
    @Test func closingLastConsumerCancelsSlowTransfer() async throws {
        let repository = ConversationImageRepository()
        let counter = ImageFetchCounter()
        let resource = ClientMessageImageResource(sessionID: "cancel", sourceItemID: "m", source: .managed(path: "owned"))
        let task = Task {
            try await repository.data(resource, fetch: { _ in
                await counter.increment()
                do { try await Task.sleep(for: .seconds(30)); return Data([1]) }
                catch { await counter.cancel(); throw error }
            })
        }
        while await counter.value == 0 { await Task.yield() }
        task.cancel()
        _ = try? await task.value
        for _ in 0..<100 where !(await counter.cancelled) { try await Task.sleep(for: .milliseconds(10)) }
        #expect(await counter.cancelled)
    }
}
private actor ImageFetchCounter {
    var value = 0
    var cancelled = false
    func increment() { value += 1 }
    func cancel() { cancelled = true }
}
