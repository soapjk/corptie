import Testing
import CorptieClientCore
@testable import CorptieConversation

struct CloudLoginFormTests {
    @Test func loginKeepsPasswordVerbatimAndDoesNotApplySignupMinimum() {
        var form = CloudLoginForm()
        #expect(form.validationError != nil)
        form.email = "  fixture@example.test  "
        form.password = " a "
        #expect(form.validationError == nil)
        #expect(form.address == "fixture@example.test")
        #expect(form.password == " a ")
        form.change(to: .register)
        #expect(form.password.isEmpty)
        form.name = "  "
        form.password = "test-password"
        #expect(form.validationError != nil)
        form.name = "Sample"
        #expect(form.validationError == nil)
        form.password = "short"
        #expect(form.validationError != nil)
    }

    @Test func verificationAndRecoveryNeverCarryThePasswordAcrossPages() {
        var form = CloudLoginForm(email: "test@example.test", password: "fixture", visible: true)
        form.handle(.unverified)
        #expect(form.mode == .resend)
        #expect(!form.sent && !form.visible && form.password.isEmpty)
        form.change(to: .resend, sent: true)
        #expect(form.sent)
        form.change(to: .login)
        #expect(form.address == "test@example.test")
        #expect(!form.sent && form.validationError != nil)
        form.password = "another"
        form.change(to: .recover)
        #expect(form.validationError == nil && form.password.isEmpty)
    }

    @Test func retryAndRegistrationDisabledHaveExplicitStates() {
        var form = CloudLoginForm(email: "test@example.test", password: "fixture")
        form.handle(.invalidCredentials)
        #expect(form.password.isEmpty && form.error != nil)
        form.change(to: .register)
        #expect(form.error == nil)
        form.handle(.registrationClosed)
        #expect(form.mode == .login && form.registrationClosed)
        #expect(form.error == CloudEmailError.registrationClosed.errorDescription)
    }
}
