package main

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestCollaborationWebContract(t *testing.T) {
	raw, err := os.ReadFile("../../internal/api/v1/openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := generate("https://crm.example", raw)
	if err != nil {
		t.Fatal(err)
	}
	paths := doc["paths"].(obj)
	for _, op := range collaborationEndpoints() {
		operations, ok := paths["/api/web"+op.path].(obj)
		if !ok {
			t.Fatal("missing route", op.path)
		}
		operation := operations[strings.ToLower(op.method)].(obj)
		security, err := json.Marshal(operation["security"])
		if err != nil || !strings.Contains(string(security), "session") || strings.Contains(string(security), "csrf") != (op.method != "GET") {
			t.Fatal(op, string(security), err)
		}
	}
	post := paths["/api/web"+commentPath].(obj)["post"].(obj)
	success, err := json.Marshal(post["responses"].(obj)["201"])
	if err != nil || !strings.Contains(string(success), `"#/components/schemas/Comment"`) {
		t.Fatal("missing posted browser comment", string(success), err)
	}
	schemas := doc["components"].(map[string]map[string]obj)["schemas"]
	input := schemas["CommentInput"]
	required, err := json.Marshal(input["required"])
	if err != nil || string(required) != `["id"]` || input["properties"].(obj)["attachments"] == nil ||
		schemas["Comment"]["properties"].(obj)["attachments"] == nil {
		t.Fatal("browser discussions support attachment-only comments")
	}
	get := paths["/api/web/notifications"].(obj)["get"].(obj)
	info, err := json.Marshal(get)
	if err != nil || !strings.Contains(string(info), "category") || !strings.Contains(string(info), "Inbox") {
		t.Fatal("inbox", err)
	}
}
