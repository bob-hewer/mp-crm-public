package iam

import (
	"errors"
	"testing"
	"time"
)

func TestPassiveSessionCheck(t *testing.T) {
	f := sessions(t)
	f.sliding = true
	grant, d := f.issue(t)
	before := f.db.rows[d]
	f.at = f.at.Add(30 * time.Minute)
	s, err := f.CheckSession(t.Context(), grant.Token)
	if err != nil || s.Principal.SubjectID != "user-1" || before != f.db.rows[d] || f.db.touches != 0 {
		t.Fatal(s.Principal, err)
	}
	f.at = before.ExpiresAt
	if _, err = f.CheckSession(t.Context(), grant.Token); !errors.Is(err, ErrInvalidCredential) {
		t.Fatal(err)
	}
}
