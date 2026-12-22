import Foundation
import Testing
@testable import CorptieClientCore

struct TaskFieldsRemovalTests {
    @Test func taskPayloadsDecodeWithoutDefinitionFieldsAndCommandsNeverEncodeThem() throws {
        let decoder = JSONDecoder()
        let row = Data(#"{"id":"task:1","title":"Task","projectId":"project:1","lifecycleState":"todo","executionStatus":"idle","updatedAt":"now"}"#.utf8)
        let task = try decoder.decode(ClientWorkerSession.self, from: row)
        #expect(task.title == "Task")
        let business = Data(#"{"workerSessionId":"task:1","title":"Task","status":"todo","resourceRevision":"1","summary":{"state":"ready","focus":"Focus","progress":"Progress","intervention":"not_required","reason":"","nextAction":"","generatedAt":"now","current":true}}"#.utf8)
        #expect(try decoder.decode(ClientDetailBusinessWorkerSession.self, from: business).summary.focus == "Focus")
        let creation = ClientWorkerSessionCreation(requestId:"request:1",projectId:"project:1",title:"Task",mainRoleId:"agent:1",providerId:"provider:test")
        var update = ClientWorkerSessionUpdate(requestId:"request:2"); update.title = "Renamed"
        for data in [try JSONEncoder().encode(creation), try JSONEncoder().encode(update)] {
            let object = try #require(JSONSerialization.jsonObject(with:data) as? [String:Any])
            for key in ["description", "acceptanceCriteria", "verificationCriteria"] { #expect(object[key] == nil) }
            #expect(object["title"] != nil)
        }
    }
}
