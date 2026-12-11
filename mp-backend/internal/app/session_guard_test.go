package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

type guardRepoProbe struct {
	id, want    string
	creates     []bool
	revocations int
	checkErr    error
}

func (p *guardRepoProbe) Prepare(_ context.Context, create bool) error {
	p.creates = append(p.creates, create)
	return nil
}
func (p *guardRepoProbe) Identity(context.Context) (string, error) { return p.id, nil }
func (p *guardRepoProbe) ExpectIdentity(id string)                 { p.want = id }
func (p *guardRepoProbe) RevokeAll(context.Context) error          { p.revocations++; return p.checkErr }

func TestSessionInstallationAndRecoveryWitness(t *testing.T) {
	dir := t.TempDir()
	repo := &guardRepoProbe{id: "ddadc534-4b54-4351-af41-275a01241b31"}
	g := sessionWitness{dir: dir}
	if err := g.bind(t.Context(), repo); err != nil || len(repo.creates) != 1 || !repo.creates[0] {
		t.Fatal(err)
	}
	repo.creates = nil
	if err := g.bind(t.Context(), repo); err != nil || len(repo.creates) != 0 || repo.want != repo.id {
		t.Fatal("did not pin existing identity", err)
	}
	if err := g.recordLoss(func() {}); err != nil {
		t.Fatal(err)
	}
	// Recreate the in-memory service like a daemon restart.
	g = sessionWitness{dir: dir}
	repo.checkErr = errors.New("restored store not ready")
	if err := g.recover(t.Context(), repo); err == nil {
		t.Fatal("acknowledged failed revocation")
	}
	repo.checkErr = nil
	for range 2 {
		if err := g.recover(t.Context(), repo); err != nil {
			t.Fatal(err)
		}
	}
	if repo.revocations != 2 {
		t.Fatal(repo.revocations)
	}
}
func TestExistingInstallCannotBootstrapMissingData(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "installed"), []byte("established"), 0600); err != nil {
		t.Fatal(err)
	}
	g := sessionWitness{dir: dir}
	p := &guardRepoProbe{id: "test"}
	_ = g.bind(t.Context(), p)
	if len(p.creates) != 1 || p.creates[0] {
		t.Fatal("existing deployment permitted creating a blank table")
	}
	if err := os.WriteFile(filepath.Join(dir, "identity"), []byte("invalid\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := g.bind(t.Context(), p); err == nil || len(p.creates) != 1 {
		t.Fatal("invalid external witness treated as first run")
	}

}

func TestPendingRecoveryNeverAuthorizesFirstInstall(t *testing.T) {
	dir := t.TempDir()
	w := sessionWitness{dir: dir}
	if err := w.recordLoss(func() {}); err != nil {
		t.Fatal(err)
	}
	repo := &guardRepoProbe{id: "836d8c8a-460f-4f69-80e4-2046d0057034"}
	if err := w.bind(t.Context(), repo); err != nil {
		t.Fatal(err)
	}
	if len(repo.creates) != 1 || repo.creates[0] {
		t.Fatal("recovery marker treated as a fresh deployment")
	}
}
