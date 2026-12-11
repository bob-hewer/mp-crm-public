package web

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/iam"
	"testing"
)

func TestAdminMetadataRequiresAnAuthenticatedSession(t *testing.T) {
	h := NewRouter(origin, Providers{Sessions: new(testIAM)})
	for _, method := range []string{"GET", "POST"} {
		w := call(h, method, "/admin/metadata", "", "Origin", origin)
		if w.Code != http.StatusUnauthorized {
			t.Errorf("%s without session: status %d, want 401", method, w.Code)
		}
	}
}

var previousRevision = strings.Repeat("a", 64)
var savedRevision = strings.Repeat("b", 64)

const adminPath = "/admin/metadata"

type metadataSpy struct {
	views, submits int
	err            error
	expected       string
	objects        map[string]json.RawMessage
}

func (s *metadataSpy) View(context.Context) (metadata.ManagerView, error) {
	s.views++
	return metadata.ManagerView{Revision: previousRevision}, s.err
}
func (s *metadataSpy) SubmitAs(_ context.Context, _ iam.Principal, expected string, objects map[string]json.RawMessage) (string, error) {
	s.submits++
	s.expected, s.objects = expected, objects
	return savedRevision, s.err
}

func TestAdminMetadataGETAndSingleExplicitSave(t *testing.T) {
	service := new(metadataSpy)
	var grants int
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: service, CanAccessResource: func(_ context.Context, p iam.Principal, namespace, resource, action string) (bool, error) {
		grants++
		if p.SubjectID != "account" || p.KeyID != "" || namespace != "admin" || resource != "metadata" || (grants == 1 && action != "read") || (grants == 2 && action != "update") {
			t.Fatal("wrong principal", p)
		}
		return true, nil
	}})
	cookie := h.cookie(sessionCookie, "").Name + "=signed-in"
	w := call(h, "GET", adminPath, "", "Cookie", cookie)
	if w.Code != 200 || !strings.Contains(w.Body.String(), previousRevision) || grants != 1 || service.views != 1 || service.submits != 0 {
		t.Fatal(w.Code, w.Body.String(), grants, service)
	}
	// The full batch reaches one save operation without losing an exact JSON integer.
	body := fmt.Sprintf(`{"revision":%q,"objects":{"Deal":{"settings":{"counter":9007199254740993}},"Note":{}}}`, previousRevision)
	w = call(h, "POST", adminPath, body, "Cookie", cookie, "Referer", origin+"/app", "X-CSRF-Token", "session-csrf", "Content-Type", "application/json")
	if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"revision":"`+savedRevision+`"}` || grants != 2 || service.views != 1 || service.submits != 1 || service.expected != previousRevision || len(service.objects) != 2 || string(service.objects["Deal"]) != `{"settings":{"counter":9007199254740993}}` {
		t.Fatal(w.Code, w.Body.String(), grants, service)
	}
}

func TestAdminMetadataGuardsBeforeServiceOrBody(t *testing.T) {
	for _, tc := range []struct {
		name, method string
		headers      []string
		permission   bool
		unavailable  bool
		want         int
	}{
		{"ordinary reader", "GET", nil, false, false, 403},
		{"ordinary writer", "POST", []string{"Origin", origin, "X-CSRF-Token", "session-csrf"}, false, false, 403},
		{"permission provider unavailable", "GET", nil, false, true, 503},
		{"no csrf", "POST", []string{"Origin", origin}, true, false, 403},
		{"multiple csrf headers", "POST", []string{"Origin", origin, "X-CSRF-Token", "session-csrf", "X-CSRF-Token", "session-csrf"}, true, false, 403},
		{"untrusted origin", "POST", []string{"Origin", "https://elsewhere.test", "X-CSRF-Token", "session-csrf"}, true, false, 403},
		{"bearer header", "GET", []string{"Authorization", "Bearer ignored"}, true, false, 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := new(metadataSpy)
			h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: svc, CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) {
				if tc.unavailable {
					return true, errors.New("private marker")
				}
				return tc.permission, nil
			}})
			headers := append([]string{"Cookie", h.cookie(sessionCookie, "").Name + "=signed-in"}, tc.headers...)
			w := call(h, tc.method, adminPath, `malformed`, headers...)
			if w.Code != tc.want || svc.submits != 0 || svc.views != 0 || strings.Contains(w.Body.String(), "private marker") {
				t.Fatal(w.Code, w.Body.String(), svc)
			}
		})
	}
	for _, p := range []Providers{
		{Sessions: new(testIAM), Metadata: new(metadataSpy)},
		{Sessions: new(testIAM), CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) { return true, nil }},
	} {
		h := NewRouter(origin, p)
		if w := call(h, "GET", adminPath, "", "Cookie", h.cookie(sessionCookie, "").Name+"=signed-in"); w.Code != 503 {
			t.Fatal("missing provider", w.Code)
		}
	}
}
func TestAdminMetadataRejectsMalformedBatches(t *testing.T) {
	service := new(metadataSpy)
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: service, CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) { return true, nil }})
	prefix := `{"revision":"` + previousRevision + `","objects":`
	for _, tc := range []struct {
		name, body, media string
		want              int
	}{
		{"unknown member", prefix + `{"Foo":{}},"other":true}`, "application/json", 400},
		{"duplicate key", prefix + `{"Foo":{"key":1,"key":2}}}`, "application/json", 400},
		{"duplicate object", prefix + `{"Foo":{},"Foo":{}}}`, "application/json", 400},
		{"invalid key", prefix + `{"../Foo":{}}}`, "application/json", 400},
		{"empty batch", prefix + `{}}`, "application/json", 400},
		{"null document", prefix + `{"Foo":null}}`, "application/json", 400},
		{"bad revision", `{"revision":"bad","objects":{"Foo":{}}}`, "application/json", 400},
		{"missing revision", `{"objects":{"Foo":{}}}`, "application/json", 400},
		{"trailing input", prefix + `{"Foo":{}}} true`, "application/json", 400},
		{"wrong media", prefix + `{"Foo":{}}}`, "text/plain", 415},
		{"oversized", strings.Repeat(" ", (1<<20)+1), "application/json", 413},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := call(h, "POST", adminPath, tc.body, "Cookie", h.cookie(sessionCookie, "").Name+"=signed-in", "Origin", origin, "Content-Type", tc.media, "X-CSRF-Token", "session-csrf")
			if w.Code != tc.want || service.submits != 0 {
				t.Fatal(w.Code, w.Body.String(), service.submits)
			}
		})
	}
}
func TestAdminMetadataPublicationFailuresNeverExposeDiagnostics(t *testing.T) {
	service := new(metadataSpy)
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Metadata: service, CanAccessResource: func(context.Context, iam.Principal, string, string, string) (bool, error) { return true, nil }})
	for _, tc := range []struct {
		err  error
		want int
	}{
		{metadata.ErrInvalidChange, 400}, {metadata.ErrChangeForbidden, 403}, {metadata.ErrRevisionConflict, 409}, {errors.New("database failure"), 503},
	} {
		service.err = fmt.Errorf("private marker: %w", tc.err)
		w := call(h, "POST", adminPath, `{"revision":"`+previousRevision+`","objects":{"Foo":{}}}`, "Origin", origin, "Content-Type", "application/json", "Cookie", h.cookie(sessionCookie, "").Name+"=signed-in", "X-CSRF-Token", "session-csrf")
		if w.Code != tc.want || strings.Contains(w.Body.String(), "private marker") || strings.Contains(w.Body.String(), savedRevision) {
			t.Fatal(w.Code, w.Body.String())
		}
	}
}
