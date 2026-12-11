package metadata

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"mpcrm/internal/core/metadata"
)

// Keep the files, compiler, journal and published cache real. Only PostgreSQL's
// transaction result and subsequent availability are under the test's control.
type submitRecoveryFixture struct {
	service              *Service
	base, next, accepted string
	preparedRecords      string
	documents            map[string]json.RawMessage
	objectDir            string
}

func newSubmitRecoveryFixture(t *testing.T) *submitRecoveryFixture {
	t.Helper()
	root, state, obj, docs := saveFixture(t)
	docs["Lead"] = json.RawMessage("{ \"fields\": {\"title\": {\"type\": \"short_text\"}} }\n")
	f := &submitRecoveryFixture{documents: docs, objectDir: obj}
	f.service = NewService(root, state, func(_ context.Context, c *metadata.Catalog, install bool, expected string) error {
		if !install || expected != "" {
			t.Fatal("expected a fresh installation")
		}
		f.accepted = c.Digest()
		return nil
	}, func(ctx context.Context) (string, error) {
		return f.accepted, ctx.Err()
	})
	f.service.prepareRecords = func(c *metadata.Catalog) { f.preparedRecords = c.Digest() }
	if err := f.service.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.base = f.accepted
	next, err := f.service.candidate(sourceChanges{Objects: docs})
	if err != nil {
		t.Fatal(err)
	}
	f.next = next.Digest()
	if f.next == f.base {
		t.Fatal("expected distinct initial and candidate revisions")
	}
	return f
}

func (f *submitRecoveryFixture) checkFiles(t *testing.T, committed bool) {
	t.Helper()
	for key, saved := range f.documents {
		got, err := os.ReadFile(filepath.Join(f.objectDir, key+".json"))
		want := []byte(saved)
		if !committed {
			if key == "Note" {
				if !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("uncommitted Note is visible: %q, %v", got, err)
				}
				continue
			}
			want = []byte("{}\n")
		}
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("%s source = %q, %v, want %q", key, got, err, want)
		}
	}
}

func (f *submitRecoveryFixture) checkJournal(t *testing.T, want bool) {
	t.Helper()
	if got, err := hasObjectSave(f.service.stateDir); err != nil || got != want {
		t.Fatalf("pending journal = %v, %v, want %v", got, err, want)
	}
}

func (f *submitRecoveryFixture) checkView(t *testing.T, want string) {
	t.Helper()
	v, err := f.service.View(t.Context())
	if want == "" {
		if err == nil || v.Revision != "" {
			t.Fatalf("unconfirmed revision visible: %q, %v", v.Revision, err)
		}
	} else if want != f.preparedRecords {
		t.Fatalf("active revision %q has record bindings for %q", want, f.preparedRecords)
	} else if err != nil || v.Revision != want {
		t.Fatalf("visible revision = %q, %v, want %q", v.Revision, err, want)
	}
}

func TestSubmitResolvesFailedCommitReplyFromDatabase(t *testing.T) {
	for _, tc := range []struct {
		name      string
		committed bool
	}{
		{"committed", true},
		{"rolled back", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSubmitRecoveryFixture(t)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			f.service.apply = func(_ context.Context, c *metadata.Catalog, install bool, expected string) error {
				if install || expected != f.base || c.Digest() != f.next {
					t.Fatal("wrong conditional publication")
				}
				if tc.committed {
					f.accepted = c.Digest()
				}
				cancel() // The caller disconnects before receiving the commit reply.
				return context.Canceled
			}
			rev, err := f.service.Submit(ctx, f.base, f.documents)
			if tc.committed {
				if err != nil || rev != f.next {
					t.Fatalf("confirmed save = %q, %v, want %q", rev, err, f.next)
				}
			} else if !errors.Is(err, context.Canceled) || rev != "" {
				t.Fatalf("rolled-back save = %q, %v", rev, err)
			}
			f.checkFiles(t, tc.committed)
			f.checkJournal(t, false)
			f.checkView(t, f.accepted)
		})
	}
}

func TestSubmitRecoversAfterPublicationDigestBecomesReadable(t *testing.T) {
	for _, tc := range []struct {
		name      string
		committed bool
		drift     bool
	}{
		{"committed", true, false},
		{"rolled back", false, false},
		{"unpublished operator edit", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newSubmitRecoveryFixture(t)
			errReply, errRead := errors.New("publication reply lost"), errors.New("database unreachable")
			f.service.apply = func(_ context.Context, c *metadata.Catalog, _ bool, _ string) error {
				if tc.committed {
					f.accepted = c.Digest()
				}
				return errReply
			}
			f.service.current = func(context.Context) (string, error) { return "", errRead }
			rev, err := f.service.Submit(t.Context(), f.base, f.documents)
			if err == nil || rev != "" {
				t.Fatalf("unknown commit returned %q, %v", rev, err)
			}
			f.service.apply = func(context.Context, *metadata.Catalog, bool, string) error {
				t.Fatal("retried a write with an obsolete revision")
				return nil
			}
			// A GET cannot finish the Save. A retry while PostgreSQL is still down
			// must also leave every source and the pending journal untouched.
			f.checkView(t, "")
			if rev, err := f.service.Submit(t.Context(), f.base, f.documents); err == nil || rev != "" {
				t.Fatalf("retry during outage = %q, %v", rev, err)
			}
			f.checkFiles(t, false)
			f.checkJournal(t, true)

			if tc.drift {
				if err := os.WriteFile(filepath.Join(f.objectDir, "Manual.json"), []byte("{}"), 0660); err != nil {
					t.Fatal(err)
				}
			}
			f.service.current = func(ctx context.Context) (string, error) { return f.accepted, ctx.Err() }
			// The separate stale request must never make a second database change.
			rev, err = f.service.Submit(t.Context(), newSaveRevision, f.documents)
			if err == nil || rev != "" {
				t.Fatalf("save with stale token returned %q, %v", rev, err)
			}
			f.checkFiles(t, tc.committed)
			if tc.drift {
				got, err := os.ReadFile(filepath.Join(f.objectDir, "Manual.json"))
				if err != nil || string(got) != "{}" {
					t.Fatal("overwrote the operator's unpublished change", err)
				}
				f.checkView(t, "")
				return
			}
			if !errors.Is(err, metadata.ErrRevisionConflict) {
				t.Errorf("stale request after recovery = %v, want revision conflict", err)
			}
			f.checkView(t, f.accepted)
			f.checkJournal(t, false)
		})
	}
}

func TestSubmitChecksDatabaseRevisionOnUnchangedCatalog(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	f.service.apply = func(context.Context, *metadata.Catalog, bool, string) error {
		t.Fatal("attempted to republish an unchanged catalog")
		return nil
	}
	docs := map[string]json.RawMessage{"Lead": json.RawMessage("{}\n")}
	rev, err := f.service.Submit(t.Context(), f.base, docs)
	if err != nil || rev != f.base {
		t.Fatalf("unchanged save = %q, %v", rev, err)
	}
	f.accepted = f.next // A second publisher has advanced the database.
	if rev, err := f.service.Submit(t.Context(), f.base, docs); rev != "" || !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatalf("superseded unchanged save = %q, %v", rev, err)
	}
	f.checkFiles(t, false)
	f.checkJournal(t, false)
	f.checkView(t, "")
}

func TestSubmitDiscardsJournalAfterDefiniteDatabaseConflict(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	other, err := f.service.candidate(sourceChanges{Objects: map[string]json.RawMessage{"External": json.RawMessage("{}")}})
	if err != nil {
		t.Fatal(err)
	}
	f.service.apply = func(context.Context, *metadata.Catalog, bool, string) error {
		f.accepted = other.Digest()
		return metadata.ErrRevisionConflict
	}
	if rev, err := f.service.Submit(t.Context(), f.base, f.documents); rev != "" || !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatalf("conflicting save = %q, %v", rev, err)
	}
	f.checkFiles(t, false)
	f.checkJournal(t, false)
	f.checkView(t, "") // The local files cannot reconstruct the other publication.
}
