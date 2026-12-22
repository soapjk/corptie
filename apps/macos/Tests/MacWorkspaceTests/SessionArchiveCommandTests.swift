import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMac

struct SessionArchiveCommandTests {
    @Test func onlyExplicitArchiveCarriesArchiveState() throws {
        var edit = ClientWorkerSessionUpdate()
        edit.title = "Another instruction"
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(edit))
        #expect(json as? [String:String] == ["title":"Another instruction"])
        let archive = try JSONSerialization.jsonObject(with: JSONEncoder().encode(ClientWorkerSessionArchive(archived:true)))
        #expect(archive as? [String:Bool] == ["archived":true])
    }

    @Test func archiveRequiresAnExactLogicalSession() throws {
        let path = try ClientSessionOwnershipContract.path("logical:one", operation:"actions/archive", paired:false)
        #expect(path == ["sessions","logical:one","actions/archive"])
        #expect(throws: (any Error).self) {
            try ClientSessionOwnershipContract.path(nil, operation:"actions/archive", paired:false)
        }
    }
}
