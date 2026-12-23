import Foundation
import SQLite3

/// Only committed stream records live here. The transport, credentials, message
/// bodies and optimistic UI state never enter this database.
public actor ClientInventoryStore {
    public static let shared = ClientInventoryStore()
    private let directory: URL
    private var connection: Database?

    public init(directory: URL? = nil) {
        self.directory = directory ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Corptie/Inventory", isDirectory: true)
    }

    private final class Database {
        let handle: OpaquePointer
        init(_ directory: URL) throws {
            var folder = directory
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try folder.setResourceValues(values)
            var db: OpaquePointer?
            let path = directory.appendingPathComponent("inventory.sqlite").path
            guard sqlite3_open(path, &db) == SQLITE_OK, let db else {
                sqlite3_close(db)
                throw Failure.storage
            }
            handle = db
        }
        deinit { sqlite3_close(handle) }
    }

    private enum Failure: Error { case storage, revision }
    private func database() throws -> OpaquePointer {
        if let connection { return connection.handle }
        let db = try Database(directory)
        try execute(db.handle, """
            PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS inventory (
                scope TEXT NOT NULL, kind INTEGER NOT NULL, id TEXT NOT NULL, body BLOB NOT NULL,
                PRIMARY KEY(scope,kind,id)
            );
            CREATE TABLE IF NOT EXISTS checkpoints (scope TEXT PRIMARY KEY, revision INTEGER NOT NULL);
            """)
        connection = db
        return db.handle
    }

    private func execute(_ db: OpaquePointer, _ sql: String) throws {
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw Failure.storage }
    }

    private func statement<T>(_ db: OpaquePointer, _ sql: String, _ scope: String,
                              _ body: (OpaquePointer) throws -> T) throws -> T {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { throw Failure.storage }
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_bind_text(stmt, 1, scope, -1, transient) == SQLITE_OK else { throw Failure.storage }
        return try body(stmt)
    }

    nonisolated private var transient: sqlite3_destructor_type { unsafeBitCast(-1, to: sqlite3_destructor_type.self) }

    private func revision(_ db: OpaquePointer, _ scope: String) throws -> Int? {
        try statement(db, "SELECT revision FROM checkpoints WHERE scope=?", scope) { stmt in
            switch sqlite3_step(stmt) {
            case SQLITE_DONE: return nil
            case SQLITE_ROW: return Int(sqlite3_column_int64(stmt, 0))
            default: throw Failure.storage
            }
        }
    }

    public func load(scope: String) throws -> ClientInventoryDelta? {
        let db = try database()
        guard let version = try revision(db, scope) else { return nil }
        return try statement(db, "SELECT kind,body FROM inventory WHERE scope=? ORDER BY rowid", scope) { stmt in
            var projects: [ClientProject] = [], tasks: [ClientWorkerSession] = [], sessions: [ClientSession] = []
            let decoder = JSONDecoder()
            while true {
                switch sqlite3_step(stmt) {
                case SQLITE_DONE:
                    return ClientInventoryDelta(snapshot: .init(schemaVersion: 2, revision: version,
                        projects: projects, workerSessions: tasks, sessions: sessions))
                case SQLITE_ROW:
                    guard let bytes = sqlite3_column_blob(stmt, 1) else { throw Failure.storage }
                    let data = Data(bytes: bytes, count: Int(sqlite3_column_bytes(stmt, 1)))
                    switch sqlite3_column_int(stmt, 0) {
                    case 0: projects.append(try decoder.decode(ClientProject.self, from: data))
                    case 1: tasks.append(try decoder.decode(ClientWorkerSession.self, from: data))
                    case 2: sessions.append(try decoder.decode(ClientSession.self, from: data))
                    default: throw Failure.storage
                    }
                default: throw Failure.storage
                }
            }
        }
    }

    private func transaction(_ body: (OpaquePointer) throws -> Void) throws {
        let db = try database()
        try execute(db, "BEGIN IMMEDIATE")
        do {
            try body(db)
            try execute(db, "COMMIT")
        } catch {
            try? execute(db, "ROLLBACK")
            throw error
        }
    }

    private func clear(_ db: OpaquePointer, scope: String) throws {
        for sql in ["DELETE FROM inventory WHERE scope=?", "DELETE FROM checkpoints WHERE scope=?"] {
            try statement(db, sql, scope) { stmt in
                guard sqlite3_step(stmt) == SQLITE_DONE else { throw Failure.storage }
            }
        }
    }

    public func scopes(withPrefix prefix: String) throws -> [String] {
        try statement(database(), "SELECT scope FROM checkpoints WHERE instr(scope,?)=1", prefix) { stmt in
            var result: [String] = []
            while true {
                switch sqlite3_step(stmt) {
                case SQLITE_ROW: result.append(String(cString: sqlite3_column_text(stmt, 0)))
                case SQLITE_DONE: return result
                default: throw Failure.storage
                }
            }
        }
    }

    public func remove(scope: String) throws {
        try transaction { db in try clear(db, scope: scope) }
    }

    public func apply(_ delta: ClientInventoryDelta, scope: String) throws {
        try transaction { db in
            if delta.reset {
                try clear(db, scope: scope)
            } else {
                guard let base = try revision(db, scope), base == delta.baseRevision,
                      delta.revision >= base else { throw Failure.revision }
            }
            let encoder = JSONEncoder()
            try statement(db, """
                INSERT INTO inventory(scope,kind,id,body) VALUES(?,?,?,?)
                ON CONFLICT(scope,kind,id) DO UPDATE SET body=excluded.body
                """, scope) { stmt in
                func write<Row: Identifiable & Encodable>(_ rows: [Row], kind: Int32) throws where Row.ID == String {
                    for row in rows {
                        let data = try encoder.encode(row)
                        let result = data.withUnsafeBytes { sqlite3_bind_blob(stmt, 4, $0.baseAddress, Int32($0.count), transient) }
                        guard result == SQLITE_OK, sqlite3_bind_int(stmt, 2, kind) == SQLITE_OK,
                              sqlite3_bind_text(stmt, 3, row.id, -1, transient) == SQLITE_OK,
                              sqlite3_step(stmt) == SQLITE_DONE, sqlite3_reset(stmt) == SQLITE_OK else { throw Failure.storage }
                    }
                }
                try write(delta.upserts.projects, kind: 0)
                try write(delta.upserts.workerSessions, kind: 1)
                try write(delta.upserts.sessions, kind: 2)
            }
            try statement(db, "DELETE FROM inventory WHERE scope=? AND kind=? AND id=?", scope) { stmt in
                for (kind, ids) in [delta.deletes.projects, delta.deletes.workerSessions, delta.deletes.sessions].enumerated() {
                    for id in ids {
                        guard sqlite3_bind_int(stmt, 2, Int32(kind)) == SQLITE_OK,
                              sqlite3_bind_text(stmt, 3, id, -1, transient) == SQLITE_OK,
                              sqlite3_step(stmt) == SQLITE_DONE, sqlite3_reset(stmt) == SQLITE_OK else { throw Failure.storage }
                    }
                }
            }
            try statement(db, "INSERT OR REPLACE INTO checkpoints VALUES(?,?)", scope) { stmt in
                guard sqlite3_bind_int64(stmt, 2, Int64(delta.revision)) == SQLITE_OK,
                      sqlite3_step(stmt) == SQLITE_DONE else { throw Failure.storage }
            }
        }
    }
}
