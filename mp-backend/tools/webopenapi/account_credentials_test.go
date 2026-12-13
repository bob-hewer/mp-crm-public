package main

import (
	"os"
	"slices"
	"testing"
)

func TestWebContractLoginFeedback(t *testing.T) {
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
	response := func(path, code, component string) obj {
		t.Helper()
		op := paths["/api/web/iam/"+path].(obj)["post"].(obj)
		r := op["responses"].(obj)[code].(obj)
		body := r["content"].(obj)["application/json"].(obj)["schema"].(obj)
		if body["$ref"] != "#/components/schemas/"+component || schemas[component] == nil {
			t.Fatalf("%s HTTP %s: %v", path, code, r)
		}
		return r
	}
	response("login", "401", "LoginUnauthorized")
	response("login/challenge", "401", "WebError")
	response("password/change", "401", "WebError")
	response("password/change", "429", "WebError")
	for _, path := range []string{"login", "login/challenge"} {
		limited := response(path, "429", "LoginThrottled")
		header := limited["headers"].(obj)["Retry-After"].(obj)
		seconds := header["schema"].(obj)
		if header["required"] == true || seconds["type"] != "integer" || seconds["minimum"] != 1 {
			t.Errorf("%s Retry-After: %v", path, header)
		}
	}
	unauthorized := schemas["LoginUnauthorized"]
	props := unauthorized["properties"].(obj)
	attempts := props["remainingAttempts"].(obj)
	if unauthorized["additionalProperties"] != false || len(props) != 2 || !slices.Equal(unauthorized["required"].([]string), []string{"error"}) ||
		props["error"].(obj)["const"] != "unauthorized" || attempts["type"] != "integer" || attempts["minimum"] != 1 || attempts["maximum"] != 5 {
		t.Fatalf("unexpected credential feedback: %v", unauthorized)
	}

	// Each closed response permits exactly one kind of feedback, or none.
	variants := schemas["LoginThrottled"]["oneOf"].([]any)
	var busy, timed, manual bool
	for _, v := range variants {
		item := v.(obj)
		fields := item["properties"].(obj)
		required := item["required"].([]string)
		if item["additionalProperties"] != false || len(required) != len(fields) || !slices.Contains(required, "error") || fields["error"].(obj)["const"] != "too_many_login_attempts" {
			t.Fatalf("unexpected restriction fields: %v", item)
		}
		switch {
		case len(fields) == 1:
			busy = true
		case len(fields) == 2 && slices.Contains(required, "retryAfterSeconds"):
			seconds := fields["retryAfterSeconds"].(obj)
			timed = seconds["type"] == "integer" && seconds["minimum"] == 1
		case len(fields) == 2 && slices.Contains(required, "requiresManualReset"):
			manual = fields["requiresManualReset"].(obj)["const"] == true
		}
	}
	if len(variants) != 3 || !busy || !timed || !manual {
		t.Fatalf("expected distinct busy, timed and manual restrictions: %v", variants)
	}
}
