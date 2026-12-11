package v1

import (
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

func openAPI(t *testing.T) map[string]any {
	t.Helper()
	data, err := os.ReadFile("openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal(err)
	}
	return document
}

func objectAt(t *testing.T, data map[string]any, keys ...string) map[string]any {
	t.Helper()
	for _, key := range keys {
		value, ok := data[key].(map[string]any)
		if !ok {
			t.Fatalf("missing OpenAPI object %v at %s", keys, key)
		}
		data = value
	}
	return data
}

func TestOpenAPIRoutesAndSchemas(t *testing.T) {
	doc := openAPI(t)
	paths := objectAt(t, doc, "paths")
	ops := objectAt(t, paths, "/api/v1")
	if doc["openapi"] != "3.1.0" || len(paths) != 1 || len(ops) != 1 {
		t.Fatal("expected a single versioned operation in the OpenAPI 3.1 contract")
	}
	get := objectAt(t, ops, "get")
	wantSecurity := []any{map[string]any{"apiKeyBearer": []any{}}}
	scheme := objectAt(t, doc, "components", "securitySchemes", "apiKeyBearer")
	if !reflect.DeepEqual(get["security"], wantSecurity) || scheme["type"] != "http" || scheme["scheme"] != "bearer" {
		t.Fatal("GET must require the HTTP Bearer security scheme")
	}
	for code, name := range map[string]string{"200": "Version", "401": "Unauthorized", "503": "Unavailable"} {
		if ref := objectAt(t, get, "responses", code)["$ref"]; ref != "#/components/responses/"+name {
			t.Errorf("GET response %s has reference %q", code, ref)
		}
	}
	schemas := objectAt(t, doc, "components", "schemas")
	for name, fields := range map[string][]any{"Version": {"version"}, "ErrorResponse": {"error"}, "Error": {"code", "message"}} {
		schema := objectAt(t, schemas, name)
		if schema["type"] != "object" || schema["additionalProperties"] != false || !reflect.DeepEqual(schema["required"], fields) {
			t.Errorf("unexpected schema for %s: %v", name, schema)
		}
	}
	if v := objectAt(t, schemas, "Version", "properties", "version"); v["const"] != "v1" || v["type"] != "string" {
		t.Errorf("unexpected version property: %v", v)
	}
}
