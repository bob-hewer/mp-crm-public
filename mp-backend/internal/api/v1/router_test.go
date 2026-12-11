package v1

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"mpcrm/internal/iam"
)

type lookupFunc func(context.Context, string) (iam.Principal, error)

func (f lookupFunc) AuthenticateKey(ctx context.Context, token string) (iam.Principal, error) {
	return f(ctx, token)
}

func call(t *testing.T, h http.Handler, method, path string, auth ...string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, path, nil)
	for _, credential := range auth {
		r.Header.Add("Authorization", credential)
	}
	r.AddCookie(&http.Cookie{Name: "session", Value: "cookie-owner"})
	r.Header.Set("Origin", "https://browser.example")
	out := httptest.NewRecorder()
	h.ServeHTTP(out, r)
	if out.Header().Get("Access-Control-Allow-Origin") != "" || out.Header().Get("Access-Control-Allow-Credentials") != "" {
		t.Error("integration router allowed cross-origin browser access")
	}
	return out
}

func TestOnlyOneBearerCredentialCanReachIAM(t *testing.T) {
	h := NewRouter(lookupFunc(func(context.Context, string) (iam.Principal, error) {
		t.Fatal("invalid header or browser cookie reached API key lookup")
		return iam.Principal{}, nil
	}))
	for _, values := range [][]string{nil, {""}, {"Basic key"}, {"Bearer"}, {"Bearer "}, {"Bearer key someone"}, {"Bearer key, Bearer two"}, {"Bearer a=b"}, {"Bearer ="},
		{"Bearer key", "Bearer key"}, {"Bearer key", ""}, {"Bearer key", "Basic other"}, {"Bearer key:colon"}, {"Bearer\tkey"}} {
		r := call(t, h, "GET", "/", values...)
		if r.Code != 401 || r.Header().Get("WWW-Authenticate") != "Bearer" {
			t.Errorf("%q: status %d, headers %v", values, r.Code, r.Header())
		}
	}
}

func TestMiddlewarePassesOnlyKeyOwnerAndKeyConstraints(t *testing.T) {
	owner := iam.Principal{SubjectID: "key-owner", KeyID: "key-id", KeyScopes: []string{"read:own"}}
	ctx := t.Context()
	token := "aB_-.~+/3=="
	auth := requireKey(lookupFunc(func(received context.Context, got string) (iam.Principal, error) {
		if got != token || received != ctx {
			t.Errorf("wrong key lookup input")
		}
		return owner, nil
	}), func(w http.ResponseWriter, _ *http.Request, principal iam.Principal) {
		w.WriteHeader(http.StatusNoContent)
		if !reflect.DeepEqual(principal, owner) {
			t.Errorf("principal = %#v", principal)
		}
	})
	req := httptest.NewRequestWithContext(ctx, "GET", "/", nil)
	req.AddCookie(&http.Cookie{Name: "session", Value: "browser-admin"})
	req.Header.Set("Authorization", "bEaReR  "+token)
	req.Header.Set("X-User-ID", "untrusted")
	req.Header.Set("X-Key-Scopes", "all")
	rec := httptest.NewRecorder()
	auth.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Errorf("authenticated handler did not run: status %d", rec.Code)
	}
}

func TestOpenAPIExamplesMatchRouterResponses(t *testing.T) {
	doc := openAPI(t)
	docResponses := objectAt(t, doc, "components", "responses")
	for _, tc := range []struct {
		name, method, path, token string
		keys                      APIKeys
		status                    int
		contract                  string
	}{
		{"accepted", "GET", "/", "Bearer key", keyDecision(iam.Principal{SubjectID: "owner", KeyID: "key"}, nil), 200, "Version"},
		{"no IAM", "GET", "/", "Bearer key", nil, 503, "Unavailable"},
		{"missing key", "GET", "/", "", nil, 401, "Unauthorized"},
		{"query credential ignored", "GET", "/?access_token=key", "", nil, 401, "Unauthorized"},
		{"IAM unavailable", "GET", "/", "Bearer key", keyDecision(iam.Principal{}, errors.New("upstream private info")), 503, "Unavailable"},
		{"invalid key", "GET", "/", "Bearer key", keyDecision(iam.Principal{}, fmt.Errorf("private info: %w", iam.ErrInvalidCredential)), 401, "Unauthorized"},
		{"owner missing", "GET", "/", "Bearer key", keyDecision(iam.Principal{KeyID: "key"}, nil), 401, "Unauthorized"},
		{"key ID missing", "GET", "/", "Bearer key", keyDecision(iam.Principal{SubjectID: "owner"}, nil), 401, "Unauthorized"},
		{"blank owner", "GET", "/", "Bearer key", keyDecision(iam.Principal{SubjectID: " ", KeyID: "key"}, nil), 401, "Unauthorized"},
		{"unknown path", "GET", "/missing", "", nil, 404, "NotFound"},
		{"nested path", "GET", "/v1/sub", "", nil, 404, "NotFound"},
		{"no implicit HEAD", "HEAD", "/", "", nil, 405, "MethodNotAllowed"},
		{"no implicit OPTIONS", "OPTIONS", "/", "", nil, 405, "MethodNotAllowed"},
		{"write method", "POST", "/", "", nil, 405, "MethodNotAllowed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out := call(t, NewRouter(tc.keys), tc.method, tc.path, tc.token)
			if out.Code != tc.status || out.Header().Get("Content-Type") != "application/json" || out.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status %d, headers %v", out.Code, out.Header())
			}
			def := objectAt(t, docResponses, tc.contract)
			if tc.status == 405 {
				validateHeader(t, out, def, "Allow", "GET")
			}
			if tc.status == 401 {
				validateHeader(t, out, def, "WWW-Authenticate", "Bearer")
			}
			media := objectAt(t, def, "content", "application/json")
			expectedType := "ErrorResponse"
			if tc.status == 200 {
				expectedType = "Version"
			}
			if ref := objectAt(t, media, "schema")["$ref"]; ref != "#/components/schemas/"+expectedType {
				t.Fatalf("schema reference = %v", ref)
			}
			// net/http suppresses the response body for HEAD on the wire.
			if tc.method == http.MethodHead {
				return
			}
			var body map[string]any
			if err := json.Unmarshal(out.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(body, media["example"]) {
				t.Errorf("response %v differs from published example %v", body, media["example"])
			}
		})
	}
}

func keyDecision(p iam.Principal, err error) APIKeys {
	return lookupFunc(func(context.Context, string) (iam.Principal, error) { return p, err })
}

func validateHeader(t *testing.T, out *httptest.ResponseRecorder, doc map[string]any, name, want string) {
	t.Helper()
	header := objectAt(t, doc, "headers", name, "schema")
	if header["const"] != want || out.Header().Get(name) != want {
		t.Errorf("%s: documented %v, actual %v", name, header, out.Header().Values(name))
	}
}
