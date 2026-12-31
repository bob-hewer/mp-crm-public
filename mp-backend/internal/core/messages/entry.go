package messages

// Only strings displayed before authentication may cross the session boundary.
// New messages require an explicit decision even within an existing namespace.
var entryKeys = []string{
	"feedback.dismissMessage",
	"app.name", "auth.checking", "auth.signIn",
	"auth.create", "auth.login", "auth.rememberMe",
	"auth.resetTitle", "auth.newPassword", "auth.savePassword",
	"auth.invalidReset", "auth.resetFailed", "auth.resetDone",
	"auth.backToLogin", "auth.password", "auth.signInHint",
	"auth.emailHint", "auth.checkingInvitation", "auth.emailTaken",
	"auth.loginTaken", "auth.usernameRules", "auth.emailRules",
	"auth.passwordRules", "auth.passwordShort", "auth.passwordLong",
	"auth.passwordEncoding", "auth.remainingAttempts", "auth.hoursMinutes",
	"auth.minutes", "auth.loginBlocked", "auth.loginLimitReason",
	"auth.loginCountdown", "auth.tooManyAttempts", "auth.untrustedOrigin",
	"auth.expiredAttempt", "auth.invitationRequired", "auth.unavailable",
	"auth.retryHint", "auth.retry", "auth.invalidCredentials",
	"auth.invalidInvitation", "auth.signInFailed", "auth.registeredSignIn",
	"auth.registrationFailed", "auth.showPassword", "auth.hidePassword",
	"auth.required", "auth.usernameLength", "auth.usernameStart",
	"auth.loginTitle", "auth.setupTitle", "auth.invitationTitle",
	"auth.email", "auth.name", "auth.nameInvalid",
	"auth.nameLong", "auth.usernameHint", "update.available",
	"update.later", "update.reload", "update.confirm",
	"update.unsaved",
	"primitives.themeChoice", "primitives.light", "primitives.dark", "primitives.systemTheme",
	"primitives.languageChoice", "primitives.russian", "primitives.ruShort", "primitives.english", "primitives.enShort",
}

// EntryOverrides validates references against the public graph alone. A link
// to a private message drops the referring template, including indirect links.
func EntryOverrides(all map[string]map[string]string) map[string]map[string]string {
	result := map[string]map[string]string{}
	for locale, edits := range all {
		signatures := factorySignatures()[locale]
		factory, selected := map[string]string{}, map[string]string{}
		for _, key := range entryKeys {
			if signature, known := signatures[key]; known {
				factory[key] = signature
				if text, ok := edits[key]; ok {
					selected[key] = text
				}
			}
		}
		if len(selected) == 0 {
			continue
		}
		for key := range ValidateCatalog(factory, selected) {
			delete(selected, key)
		}
		if len(selected) > 0 {
			result[locale] = selected
		}
	}
	return result
}
