package metadata

import (
	"encoding/json"
	"reflect"
	"strconv"
	"testing"

	"mpcrm/internal/utils/jsonutil"
)

// SourceBody checks both metadata headers before returning the editable contents.
func SourceBody(t *testing.T, data []byte, revision int) map[string]any {
	t.Helper()
	return sourceBody(t, data, 1, revision)
}

func sourceBody(t *testing.T, data []byte, format, revision int) map[string]any {
	t.Helper()
	doc, err := jsonutil.ParseObject(data)
	if err != nil {
		t.Fatal(err)
	}
	if doc["RevisionVersion"] != json.Number(strconv.Itoa(revision)) || doc["FormatVersion"] != json.Number(strconv.Itoa(format)) {
		t.Fatalf("expected source revision %d with format %d, got %s", revision, format, data)
	}
	delete(doc, "RevisionVersion")
	delete(doc, "FormatVersion")
	return doc
}

func AssertSource(t *testing.T, data []byte, revision int, expected []byte) {
	t.Helper()
	want, err := jsonutil.ParseObject(expected)
	if err != nil {
		t.Fatal(err)
	}
	if body := SourceBody(t, data, revision); !reflect.DeepEqual(body, want) {
		t.Fatalf("source body = %#v, want %#v", body, want)
	}
}
