package iam

import (
	"errors"
	"strings"
	"testing"
)

func TestProfileDisplayName(t *testing.T) {
	valid := strings.Repeat("ж", MaxProfileName)
	if got, err := (ProfileChange{Version: 1, Name: " " + valid + " "}).DisplayName(); err != nil || got != valid {
		t.Fatal(got, err)
	}
	for _, test := range []ProfileChange{{Version: 1}, {Name: "Name"}, {Version: 1, Name: "\nname"}, {Version: 1, Name: " \u2003 "}, {Version: 1, Name: valid + "x"}, {Version: 1, Name: "\xff"}} {
		if _, err := test.DisplayName(); !errors.Is(err, ErrInvalidProfile) {
			t.Error(test)
		}
	}
}
