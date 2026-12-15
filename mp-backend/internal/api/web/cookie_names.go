package web

// CredentialCookieNames returns the installation-scoped names used on the wire.
// Developer tooling can describe the browser contract for a given origin.
func (rt *Router) CredentialCookieNames() (session, challenge string) {
	return rt.cookie(sessionCookie, "").Name, rt.cookie(challengeCookie, "").Name
}
