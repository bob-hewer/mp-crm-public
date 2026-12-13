package storageadapter

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"mpcrm/internal/core/storage"
)

func BenchmarkVerifiedLocalDownload(b *testing.B) {
	d := Local{LocalRoot: b.TempDir()}
	payload := bytes.Repeat([]byte("x"), 8<<20)
	src := filepath.Join(b.TempDir(), "payload")
	if err := os.WriteFile(src, payload, 0600); err != nil {
		b.Fatal(err)
	}
	repo := &localDownloadStore{file: storage.File{ID: strings.TrimPrefix(objectKey, "files/"), Purpose: "files", Size: int64(len(payload)), SHA256: fmt.Sprintf("%x", sha256.Sum256(payload)), PrimaryID: "primary", PrimaryReady: true}}
	c, err := repo.GetConnection(b.Context(), "primary")
	if err != nil {
		b.Fatal(err)
	}
	if err = d.Put(b.Context(), c.Config, objectKey, src, repo.file.Size); err != nil {
		b.Fatal(err)
	}
	svc := storage.NewService(repo, d, nil)
	b.SetBytes(int64(len(payload)))
	for b.Loop() {
		_, body, err := svc.Download(b.Context(), "files", repo.file.ID)
		if err != nil {
			b.Fatal(err)
		}
		if err = body.Close(); err != nil {
			b.Fatal(err)
		}
	}
}
