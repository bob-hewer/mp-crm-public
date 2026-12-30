package formula

import (
	"errors"
	"testing"
)

func TestPathAndBindingBoundaries(t *testing.T) {
	for path, want := range map[string]bool{"a": true, "artists.0.company.name": true, "artists.1.company.owner.name": false, "artists.01.name": false, "artists.1.2.name": false, "artists.2": false, "company.region.code": true, "company.region.city.code": false, "": false, "test.": false, "$source.name": false} {
		if ValidPath(path) != want {
			t.Error(path)
		}
	}
	denied := errors.New("denied")
	if _, err := Compile("{a}", func(string) (string, error) { return "", denied }); !errors.Is(err, denied) {
		t.Fatalf("resolver error lost: %v", err)
	}
	if _, err := Compile("SUM({name})", func(string) (string, error) { return "text", nil }); !errors.Is(err, ErrInvalid) {
		t.Fatalf("wrong type: %v", err)
	}
}
