package web

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestACLRequiresBrowserSessionAndCSRFFromTrustedOrigin(t *testing.T) {
	h := NewRouter(origin, Providers{Sessions: new(testIAM)})
	const path = "/admin/acl/Invoice"
	cookie := h.cookie(sessionCookie, "signed-in").String()
	for _, tc := range []struct {
		method  string
		headers []string
		want    int
	}{
		{"GET", nil, http.StatusUnauthorized},
		{"GET", []string{"Cookie", cookie, "Authorization", "Bearer external"}, http.StatusUnauthorized},
		{"PUT", []string{"Cookie", cookie, "X-CSRF-Token", "session-csrf"}, http.StatusForbidden},
		{"PUT", []string{"Cookie", cookie, "Origin", origin}, http.StatusForbidden},
		{"GET", []string{"Cookie", cookie}, http.StatusServiceUnavailable},
		{"OPTIONS", []string{"Origin", origin, "Access-Control-Request-Method", "PUT"}, http.StatusNoContent},
	} {
		w := call(h, tc.method, path, "{}", tc.headers...)
		if w.Code != tc.want {
			t.Errorf("%s %v = %d, want %d", tc.method, tc.headers, w.Code, tc.want)
		}
	}
}

func TestACLWireOmitsUnrestrictedSetAndPreservesEmptySet(t *testing.T) {
	const base = `"roleId":"936ea7f4-4f0e-4936-99e7-eaa9e482a804","scope":"all","action":"read"`
	for _, tc := range []struct {
		fields          string
		valid, restrict bool
	}{
		{"", true, false}, {`,"fields":[]`, true, true}, {`,"fields":["name"]`, true, true},
		{`,"fields":null`, false, false}, {`,"Fields":[]`, false, false}, {`,"fields":[null]`, false, false},
		{`,"fields":[],"fields":["name"]`, false, false},
		{`,"fieldAccess":{"title":false},"attributeAccess":{"createdById":true}`, true, false},
		{`,"fieldAccess":{"title":"own","internal":"none"},"attributeAccess":{"amountCurrency":"group","amountValue":"all"}`, true, false},
		{`,"fieldAccess":{"title":"bogus"}`, false, false}, {`,"attributeAccess":{"amountCurrency":1}`, false, false},
		{`,"fieldAccess":null`, false, false}, {`,"attributeAccess":{"ownerId":null}`, false, false},
		{`,"fieldAccess":{"name":false,"name":true}`, false, false},
	} {
		var doc aclRequest
		err := json.Unmarshal([]byte(`{"revision":"current","grants":[{`+base+tc.fields+`}]}`), &doc)
		if (err == nil) != tc.valid {
			t.Fatalf("fields %s: %v", tc.fields, err)
		}
		if err != nil {
			continue
		}
		encoded, err := json.Marshal(doc.ObjectACL)
		if err != nil {
			t.Fatal(err)
		}
		if got := strings.Contains(string(encoded), `"fields":`); got != tc.restrict {
			t.Fatalf("field grant changed during round-trip: %s", encoded)
		}
	}
	var echoed aclRequest
	if err := json.Unmarshal([]byte(`{"revision":"current","availableScopes":["all","own"],"grants":[]}`), &echoed); err != nil {
		t.Fatal("reading back a valid GET response failed", err)
	}
	for _, raw := range []string{`{"revision":"current","availableScopes":[{}],"grants":[]}`, `{"revision":"current","availableScopes":["bogus"],"grants":[]}`, `{"revision":"current","grants":null}`, `{"revision":"current"}`, `{"revision":"current","grants":[],"ownerField":null}`, `{"revision":"current","Grants":[]}`, `{"revision":"current","grants":[{"roleId":"x","scope":"all"}]}`} {
		var doc aclRequest
		if json.Unmarshal([]byte(raw), &doc) == nil {
			t.Fatalf("invalid policy accepted: %s", raw)
		}
	}
}

func TestACLWriteRequiresRevisionFromRead(t *testing.T) {
	for _, raw := range []string{
		`{"grants":[]}`, `{"revision":"","grants":[]}`, `{"revision":null,"grants":[]}`,
	} {
		var doc aclRequest
		if err := json.Unmarshal([]byte(raw), &doc); err == nil {
			t.Errorf("accepted a full replacement without a revision: %s", raw)
		}
	}
}

func TestProtectedGrantWire(t *testing.T) {
	for _, extra := range []string{"", `,"fieldAccess":{}`, `,"attributeAccess":{}`, `,"fields":[]`} {
		var doc aclRequest
		err := json.Unmarshal([]byte(`{"revision":"r","grants":[{"roleId":"936ea7f4-4f0e-4936-99e7-eaa9e482a804","scope":"all","action":"protected_fields"`+extra+`}]}`), &doc)
		if (err == nil) != (extra == "") {
			t.Fatal(extra, err)
		}
	}
}
