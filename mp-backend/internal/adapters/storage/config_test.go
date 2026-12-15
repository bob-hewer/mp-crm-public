package storageadapter

import (
	"testing"

	"mpcrm/internal/core/storage"
)

func TestCredentialRotationPreservesTargetAndWebDAVIdentity(t *testing.T) {
	config := func(typ, root, endpoint, user, pass string) storage.Config {
		return storage.Config{Type: typ, Root: root, Options: map[string]string{"url": endpoint, "user": user, "password": pass}}
	}
	old := config("webdav", "archive", "https://dav.example/team", "staff", "old")
	d := WebDAV{}
	for _, tc := range []struct {
		name string
		next storage.Config
		want bool
	}{
		{"same account and equivalent URL", config("webdav", "", "https://DAV.EXAMPLE:443/team/archive/", "staff", "new"), true},
		{"different account", config("webdav", "archive", "https://dav.example/team", "other", "new"), false},
		{"different root", config("webdav", "docs", "https://dav.example/team", "staff", "new"), false},
		{"different provider", storage.Config{Type: "local", Root: "archive"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if d.SameCredentialTarget(old, tc.next) != tc.want {
				t.Fatal("incorrect credential rotation decision")
			}
		})
	}
}

func TestInitializeAndVerifyLocalVolume(t *testing.T) {
	root, state := t.TempDir(), t.TempDir()
	key := make([]byte, 32)
	driver := NewLocal(root, state, key)
	if err := driver.InitializeLocalVolume(); err != nil {
		t.Fatal(err)
	}
	c := storage.Config{Type: "local"}
	if err := driver.Probe(t.Context(), c); err != nil {
		t.Fatal("cannot read own bound volume", err)
	}
	wrong := NewLocal(t.TempDir(), state, key)
	if err := wrong.InitializeLocalVolume(); err == nil {
		t.Fatal("initialized replacement for already-bound volume")
	}
	if err := wrong.Probe(t.Context(), c); err == nil {
		t.Fatal("marked unbound volume reachable")
	}
}

// These digests identify existing catalog rows. Changing their format requires
// a catalog migration even if newly-created credentials still compare equal.
func TestPersistedDestinationDigests(t *testing.T) {
	for _, tc := range []struct {
		provider storage.Adapter
		config   storage.Config
		digest   string
	}{
		{Local{}, storage.Config{Type: "local", Root: "", Options: nil}, "dc4c2d162411123459b181279c754f3c4ca1a589b2acb58305713a6f919c9818"},
		{S3{}, storage.Config{Type: "s3", Root: "crm", Options: map[string]string{"bucket": "fixture-bucket"}}, "47774817d319f0ea36dece96bfd8420d18847dbf390447fac8bbdde1f658b427"},
		{WebDAV{}, storage.Config{Type: "webdav", Root: "reports", Options: map[string]string{"url": "https://EXAMPLE.org:443/team/"}}, "d6b92f5bb203d40f20ef5b60b2d5f55db650fef06973347688d3d162d64c1d9e"},
		{&GoogleDrive{}, storage.Config{Type: "google_drive", Root: "work", Options: map[string]string{"root_folder_id": "folder_test"}}, "1d19b0eba7433a16f9ef2d55a17769ef62c0c8d86de9513f2ad4531ae6f2b7a5"},
		{YandexDisk{}, storage.Config{Type: "yandex_disk", Root: "work", Options: map[string]string{"user_id": "123"}}, "02da96c8d51cf7e55d81b7760bb99cd7e9121fb96fcd2e1949ee13d858d73ca1"},
	} {
		if tc.provider.Type() != tc.config.Type || tc.provider.Destination(tc.config) != tc.digest {
			t.Errorf("%s destination identity changed", tc.config.Type)
		}
	}
}
