import Foundation
import XCTest
import SwiftUI
#if os(macOS)
import AppKit
#endif
import CorptieClientCore
@testable import CorptieConversation

private actor ProjectGitResponses {
    var requests: [URLRequest] = []
    var failFirstWrite = true

    func response(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let url = try XCTUnwrap(request.url)
        let body = try XCTUnwrap(request.httpBody)
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        requests.append(request)
        let raw: String
        var status = 200
        switch url.lastPathComponent {
        case "port-preview":
            if payload["mode"] as? String == "merge" {
                let resolution = (payload["resolutions"] as? [[String:String]])?.first
                raw = resolution?["side"] == "source"
                    ? #"{"schemaVersion":1,"previewId":"resolved","commits":[{"oid":"1","subject":"One"}],"files":["a"]}"#
                    : #"{"schemaVersion":1,"previewId":"choice","commits":[{"oid":"1","subject":"One"}],"files":[],"conflicts":[{"key":"k","file":"a","step":"1","sourceDeleted":false,"targetDeleted":false}]}"#
                break
            }
            raw = payload["commits"] == nil
                ? #"{"schemaVersion":1,"previewId":"list","commits":[{"oid":"1","subject":"One"},{"oid":"2","subject":"Two"}],"files":[]}"#
                : #"{"schemaVersion":1,"previewId":"final","commits":[{"oid":"2","subject":"Two"},{"oid":"1","subject":"One"}],"files":["test.swift"]}"#
        case "switch-preview":
            raw = #"{"schemaVersion":1,"previewId":"change","from":"main","to":"next","sessionCount":3,"revision":1}"#
        case "port":
            if failFirstWrite {
                failFirstWrite = false
                throw URLError(.timedOut)
            }
            raw = #"{"schemaVersion":1,"ok":true}"#
        case "switch":
            raw = #"{"code":"STALE_PREVIEW","message":"Reload branches"}"#
            status = 409
        default: throw ClientConnectionError.invalidResponse
        }
        return (Data(raw.utf8), try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)))
    }

    nonisolated func api() throws -> ClientProjectGitAPI {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "https://device.invalid")!),
            data: { try await self.response($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        return ClientProjectGitAPI(transport: transport)
    }
}

@MainActor
final class ProjectGitEditorTests: XCTestCase {
    #if os(macOS)
    func testClosedPickerDoesNotBuildRowsAndFitsNarrowWidths() {
        _ = NSApplication.shared
        let branches = (1...5000).map { "release/branch-\($0)" }
        for width: CGFloat in [300, 460] {
            let picker = WorktreeTargetPicker(title: "Branch", choices: branches, id: \.self, name: \.self,
                selection: .constant(String(repeating: "long", count: 100)), restriction: { _ in
                    XCTFail("A closed picker must not evaluate the branch rows")
                    return nil
                }) { _, _ in EmptyView() }
            let host = NSHostingView(rootView: picker.frame(width: width))
            let size = host.fittingSize
            XCTAssertEqual(size.width, width, accuracy: 1)
            XCTAssertGreaterThan(size.height, 0)
            XCTAssertLessThan(size.height, 100)
        }
    }
    #endif

    private func draft() throws -> ClientProjectMaintenanceDraft {
        let options = """
        {"schemaVersion":1,"git":true,"defaultName":"Repo","maintenanceBranch":"main","revision":1,
         "branches":[{"name":"main","headOid":"abc","owner":"p"},{"name":"next","headOid":"def"},
         {"name":"release/1","headOid":"aaa","owner":"p1"},{"name":"release/2","headOid":"bbb","owner":"p2"}],
         "remoteBranches":[],"remotes":[]}
        """
        return .init(options: try JSONDecoder().decode(ClientProjectGitOptions.self, from: Data(options.utf8)))
    }

    func testOnlyTheInspectedPlainDirectoryHidesTheBranchRow() throws {
        let source = ProjectGitCreationState.Source(device: "one", location: .directory("F:/projects/sample"))
        let json = #"{"schemaVersion":1,"git":false,"defaultName":"sample","branches":[],"remoteBranches":[],"remotes":[]}"#
        let options = try JSONDecoder().decode(ClientProjectGitOptions.self, from: Data(json.utf8))
        let plain = ProjectGitCreationState(source: source, draft: .init(options: options))
        XCTAssertFalse(plain.showsFields(for: source))
        XCTAssertTrue(plain.isReady(for: source))
        XCTAssertEqual(plain.defaultName(for: source), "sample")
        XCTAssertNil(plain.maintenance(for: source))
        XCTAssertTrue(plain.showsFields(for: .init(device: "two", location: source.location)))
        XCTAssertTrue(plain.showsFields(for: .init(device: "one", location: .directory("F:/projects/repo"))))
        XCTAssertTrue(ProjectGitCreationState().showsFields(for: source))
        XCTAssertTrue(ProjectGitCreationState(source: source, draft: nil).showsFields(for: source))
        XCTAssertTrue(ProjectGitCreationState(source: source, draft: try draft()).showsFields(for: source))
    }

    func testFolderAndHostScopePreventStaleInputs() throws {
        let source = ProjectGitCreationState.Source(device: "one", location: .directory("/repo"))
        var selection = try draft()
        selection.local = "next"
        let ready = ProjectGitCreationState(source: source, draft: selection)
        XCTAssertTrue(ready.isReady(for: source))
        XCTAssertEqual(ready.maintenance(for: source)?.branch, "next")
        for other in [ProjectGitCreationState.Source(device: "two", location: .directory("/repo")),
                      .init(device: "one", location: .directory("/other"))] {
            XCTAssertFalse(ready.isReady(for: other))
            XCTAssertNil(ready.defaultName(for: other))
            XCTAssertNil(ready.maintenance(for: other))
        }
        let legacy = ProjectGitCreationState(source: source, draft: nil)
        XCTAssertTrue(legacy.isReady(for: source))
        XCTAssertNil(legacy.maintenance(for: source))
        XCTAssertFalse(ProjectGitCreationState().isReady(for: source))
    }

    func testCherryPickHasTwoReviewsAndReusesRequestAfterTimeout() async throws {
        let host = ProjectGitResponses()
        let editor = ProjectGitEditor(projectID: "p", draft: try draft())
        editor.operation = .port
        editor.portMode = .cherryPick
        for invalid in ["", "main", "next", "unknown"] {
            editor.target = invalid
            XCTAssertFalse(editor.canPreview)
        }
        editor.target = "release/1"
        await editor.preview(api: { try host.api() })
        XCTAssertNil(editor.review)
        XCTAssertFalse(editor.canPreview)
        editor.toggle("1")
        editor.target = "release/2"
        XCTAssertTrue(editor.selected.isEmpty)
        XCTAssertNil(editor.candidates)
        await editor.preview(api: { try host.api() })
        editor.toggle("not-listed")
        editor.toggle("1")
        editor.toggle("2")
        editor.toggle("1")
        editor.toggle("1")
        XCTAssertEqual(editor.selected, ["2", "1"])
        await editor.preview(api: { try host.api() })
        let review = try XCTUnwrap(editor.review)
        guard case .port(let input, let response) = review.preview else { return XCTFail("Missing port review") }
        XCTAssertEqual(input.targetBranch, "release/2")
        XCTAssertEqual(input.commits, ["2", "1"])
        XCTAssertEqual(response.files, ["test.swift"])
        var outcomes: [OperationNotificationOutcome] = []
        await editor.execute(api: { try host.api() }) { result, _ in outcomes.append(result) }
        XCTAssertTrue(editor.uncertain)
        editor.edit()
        XCTAssertEqual(editor.review?.requestId, review.requestId)
        await editor.execute(api: { try host.api() }) { result, _ in outcomes.append(result) }
        await editor.execute(api: { try host.api() }) { _, _ in XCTFail("Duplicate write") }
        XCTAssertTrue(editor.completed)
        XCTAssertEqual(outcomes, [.unconfirmed, .succeeded])
        let requests = await host.requests
        XCTAssertEqual(requests.compactMap(\.url?.lastPathComponent), ["port-preview", "port-preview", "port-preview", "port", "port"])
        XCTAssertEqual(requests.last?.httpBody, requests.dropLast().last?.httpBody)
    }

    func testConflictRequiresEveryChoiceAndCanBeCanceledBeforeContinuing() async throws {
        let host = ProjectGitResponses()
        let editor = ProjectGitEditor(projectID: "p", draft: try draft())
        editor.operation = .port
        editor.target = "release/1"
        await editor.preview(api: { try host.api() })
        XCTAssertFalse(editor.canPreview)
        XCTAssertNil(editor.review)
        XCTAssertEqual(editor.conflicts.first?.key, "k")
        editor.cancelResolutions()
        XCTAssertTrue(editor.conflicts.isEmpty)
        await editor.preview(api: { try host.api() })
        editor.choices["k"] = .source
        XCTAssertTrue(editor.canPreview)
        await editor.preview(api: { try host.api() })
        XCTAssertTrue(editor.review?.canExecute == true)
        editor.edit()
        XCTAssertTrue(editor.conflicts.isEmpty)
        let requests = await host.requests
        XCTAssertEqual(requests.compactMap(\.url?.lastPathComponent), Array(repeating: "port-preview", count: 3))
    }

    func testStalePreviewRequiresNewReviewAndEditingDiscardsIt() async throws {
        let host = ProjectGitResponses()
        let editor = ProjectGitEditor(projectID: "p", draft: try draft())
        editor.draft.local = "next"
        XCTAssertTrue(editor.canPreview)
        await editor.preview(api: { try host.api() })
        XCTAssertNotNil(editor.review)
        await editor.execute(api: { try host.api() }) { outcome, branch in
            XCTAssertEqual(outcome, .failed)
            XCTAssertNil(branch)
        }
        XCTAssertFalse(editor.uncertain)
        XCTAssertFalse(editor.completed)
        XCTAssertNotNil(editor.failure)
        await editor.execute(api: { try host.api() }) { _, _ in XCTFail("Rejected preview was reused") }
        editor.edit()
        XCTAssertTrue(editor.canPreview)
        await editor.preview(api: { try host.api() })
        editor.draft.local = ""
        XCTAssertNil(editor.review)
        XCTAssertFalse(editor.canPreview)
        let requests = await host.requests
        XCTAssertEqual(requests.compactMap(\.url?.lastPathComponent), ["switch-preview", "switch", "switch-preview"])
    }
}
