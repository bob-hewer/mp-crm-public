package web

import (
	"context"
	"net/netip"
	"testing"

	"mpcrm/internal/iam"
)

type resetLoginProbe struct {
	ip    netip.Addr
	actor iam.Principal
	err   error
}

func (p *resetLoginProbe) ResetLoginIP(_ context.Context, actor iam.Principal, ip netip.Addr) error {
	p.actor = actor
	p.ip = ip
	return p.err
}
func TestResetLoginIPRequiresAdminSessionAndCSRF(t *testing.T) {
	probe := new(resetLoginProbe)
	h := NewRouter(origin, Providers{Sessions: new(testIAM), LoginRestrictions: probe})
	const path = "/admin/iam/login-ip/reset"
	headers := []string{"Cookie", h.cookie(sessionCookie, "signed-in").String(), "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
	body := `{"ip":"::ffff:192.0.2.1"}`
	if w := call(h, "POST", path, body, headers[:4]...); w.Code != 403 {
		t.Fatal(w.Code)
	}
	if w := call(h, "POST", path, body, headers[2:]...); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if w := call(h, "POST", path, `{"ip":"192.0.2.0/24"}`, headers...); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if w := call(h, "POST", path, `{"ip":"::1","ip":"192.0.2.2"}`, headers...); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if probe.ip.IsValid() {
		t.Fatal("invalid request reached reset")
	}
	probe.err = iam.ErrLoginResetForbidden
	if w := call(h, "POST", path, body, headers...); w.Code != 403 {
		t.Fatal(w.Code)
	}
	probe.err = nil
	if w := call(h, "POST", path, body, headers...); w.Code != 204 || probe.ip.String() != "192.0.2.1" || probe.actor.SubjectID != "account" {
		t.Fatal(w.Code, probe)
	}
}
