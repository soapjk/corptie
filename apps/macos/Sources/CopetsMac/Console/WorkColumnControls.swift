/// The fixed sidebar button controls visibility independently of divider resizing.
@MainActor
protocol ProjectColumnControlling: AnyObject {
    func setProjectColumnCollapsed(_ collapsed: Bool)
}
