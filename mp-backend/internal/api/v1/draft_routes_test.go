package v1

import (
	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/iam"
	"testing"
)

func TestIntegrationAPIHasNoFormRoutes(t *testing.T) {
	const draft = "/records/Project/drafts/b626c445-6a7d-4594-98de-00e47bf27728"
	rt := NewRecordRouter(keyDecision(iam.Principal{SubjectID: "owner", KeyID: "test-key"}, nil), &recordhttp.Handler{})
	for _, tc := range [][2]string{{"GET", draft}, {"PATCH", draft}, {"DELETE", draft}, {"POST", draft + "/save"}, {"POST", "/records/Project/drafts"}} {
		if w := call(t, rt, tc[0], tc[1], "Bearer valid"); w.Code != 404 {
			t.Errorf("%v returned %d", tc, w.Code)
		}
	}
}

func TestIntegrationAPIHasNoShareViewRoute(t *testing.T) {
	rt := NewRecordRouter(keyDecision(iam.Principal{SubjectID: "owner", KeyID: "test-key"}, nil), &recordhttp.Handler{})
	if w := call(t, rt, "POST", "/records/Project/views/b626c445-6a7d-4594-98de-00e47bf27728/share", "Bearer valid"); w.Code != 404 {
		t.Fatalf("browser-only view sharing returned %d", w.Code)
	}
}
