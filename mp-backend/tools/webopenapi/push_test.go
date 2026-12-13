package main

import (
	"os"
	"testing"
)

func TestPushSessionContract(t *testing.T) {
	raw, err := os.ReadFile("../../internal/api/v1/openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := generate("https://crm.example", raw)
	if err != nil {
		t.Fatal(err)
	}
	paths := doc["paths"].(obj)
	for _, tc := range []struct{ method, path string }{
		{"get", "config"}, {"put", "subscription"}, {"delete", "subscription"}, {"post", "subscription/status"},
	} {
		group, ok := paths["/api/web/notifications/push/"+tc.path].(obj)
		if !ok || group[tc.method] == nil {
			t.Fatalf("missing push operation %v", tc)
		}
		op := group[tc.method].(obj)
		security := op["security"].([]obj)[0]
		if security["session"] == nil || tc.method != "get" && (security["csrf"] == nil || op["requestBody"] == nil) {
			t.Error(tc, op)
		}
	}
}
