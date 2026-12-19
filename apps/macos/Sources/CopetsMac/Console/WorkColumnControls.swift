/// The native divider owns mouse tracking and keyboard interaction.
@MainActor
protocol ProjectColumnControlling: AnyObject {
    func setProjectColumnCollapsed(_ collapsed: Bool)
}
