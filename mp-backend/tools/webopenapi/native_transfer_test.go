package main

import (
	"encoding/json"
	"os"
	"slices"
	"testing"
)

func TestWebContractNativeTransfer(t *testing.T) {
	raw, err := os.ReadFile("../../internal/api/v1/openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := generate("https://crm.example", raw)
	if err != nil {
		t.Fatal(err)
	}
	paths := doc["paths"].(obj)
	schemas := doc["components"].(map[string]map[string]obj)["schemas"]
	for _, tc := range [][3]string{{"export", "ConfigurationExport", "ConfigurationPackage"}, {"preview", "ConfigurationPreview", "ConfigurationReview"}, {"apply", "ConfigurationApply", "ConfigurationReview"}} {
		path := "/api/web/admin/configuration/" + tc[0]
		if paths[path] == nil {
			t.Fatal(path)
		}
		op := paths[path].(obj)["post"].(obj)
		auth, _ := json.Marshal(op["security"])
		if string(auth) != `[{"csrf":[],"session":[]}]` || op["parameters"] != nil {
			t.Fatal("authentication or unexpected parameters", path)
		}
		check := func(body obj, name string) {
			t.Helper()
			content := body["content"].(obj)
			if len(content) != 1 || content["application/json"].(obj)["schema"].(obj)["$ref"] != "#/components/schemas/"+name || schemas[name] == nil {
				t.Fatal("wrong contract", path, name)
			}
		}
		check(op["requestBody"].(obj), tc[1])
		check(op["responses"].(obj)["200"].(obj), tc[2])
		for _, code := range []string{"400", "401", "403", "409", "413", "415", "503"} {
			if op["responses"].(obj)[code] == nil {
				t.Fatal(path, code)
			}
		}
	}
	history, _ := paths["/api/web/admin/configuration/history"].(obj)
	read, _ := history["get"].(obj)
	auth, _ := json.Marshal(read["security"])
	if string(auth) != `[{"session":[]}]` || read["requestBody"] != nil || len(history) != 1 {
		t.Fatal("expected session-only transfer history")
	}
	response := read["responses"].(obj)["200"].(obj)["content"].(obj)["application/json"].(obj)["schema"].(obj)
	if response["items"].(obj)["$ref"] != "#/components/schemas/TransferOperation" ||
		schemas["ConfigurationExport"]["properties"].(obj)["sourceOnly"] == nil {
		t.Fatal("expected transfer receipts and a separate editor read")
	}
	preview, apply := schemas["ConfigurationPreview"], schemas["ConfigurationApply"]
	if preview["properties"].(obj)["digest"] != nil || !slices.Contains(apply["required"].([]string), "digest") || apply["properties"].(obj)["digest"].(obj)["pattern"] != "^[a-f0-9]{64}$" {
		t.Fatal("confirmation must be exclusive to apply")
	}
	for _, name := range []string{"package", "keepExisting", "decisions", "replacements", "objects", "records", "choices", "roles", "password", "includeMessages"} {
		if preview["properties"].(obj)[name] == nil || apply["properties"].(obj)[name] == nil {
			t.Fatal("missing option", name)
		}
	}
	if schemas["ConfigurationPackage"]["oneOf"] == nil || schemas["SystemPackage"] == nil || schemas["ConfigurationReview"]["properties"].(obj)["losses"] == nil || schemas["ConfigurationReview"]["properties"].(obj)["differences"] == nil {
		t.Fatal("missing encrypted package and consequence review")
	}
	match := schemas["ConfigurationMatch"]["properties"].(obj)
	if match["version"].(obj)["minimum"] != 0 || match["fields"].(obj)["minItems"] != nil {
		t.Fatal("package matches must permit peers with version zero and pure UUID matches")
	}
}
