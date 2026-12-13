import SwiftUI

/// A nil date stays unset until the user explicitly enables the deadline.
public struct ScheduleExpirationPicker: View {
    @Binding private var expiresAt: Date?
    private let firstRunAt: Date
    private let title: String
    private let pickerID: String

    public init(_ title: String, expiresAt: Binding<Date?>, firstRunAt: Date, pickerID: String) {
        self.title = title
        _expiresAt = expiresAt
        self.firstRunAt = firstRunAt
        self.pickerID = pickerID
    }

    public var body: some View {
        Toggle(title, isOn: Binding(
            get: { expiresAt != nil },
            set: { enabled in
                expiresAt = enabled ? max(firstRunAt, Date()).addingTimeInterval(86_400) : nil
            }
        ))
        .accessibilityIdentifier(pickerID + ".enabled")
        if let selection = Binding($expiresAt) {
            DatePicker(title, selection: selection, in: firstRunAt..., displayedComponents: [.date, .hourAndMinute])
                .labelsHidden()
                .accessibilityIdentifier(pickerID)
        }
    }
}
