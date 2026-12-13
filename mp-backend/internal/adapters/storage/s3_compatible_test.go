package storageadapter

import (
	"os"
	"testing"

	"mpcrm/internal/core/records/identity"
	"mpcrm/internal/core/storage"
)

// This opt-in check writes into a private, disposable S3-compatible bucket.
// It deliberately uses the same adapter and credential configuration as CRM.
func TestS3CompatibleServerRoundTrip(t *testing.T) {
	endpoint := os.Getenv("MPCRM_TEST_S3_ENDPOINT")
	if endpoint == "" {
		t.Skip("requires an isolated S3-compatible endpoint")
	}
	if ca := os.Getenv("MPCRM_TEST_S3_CA"); ca != "" {
		t.Setenv("SSL_CERT_FILE", ca)
	}
	options := map[string]string{"endpoint": endpoint, "bucket": os.Getenv("MPCRM_TEST_S3_BUCKET"), "access_key_id": os.Getenv("MPCRM_TEST_S3_KEY"), "secret_access_key": os.Getenv("MPCRM_TEST_S3_SECRET")}
	if region := os.Getenv("MPCRM_TEST_S3_REGION"); region != "" {
		options["region"] = region
	}
	d := S3{}
	c, err := d.Prepare(t.Context(), storage.Config{Type: d.Type(), Root: "test-" + identity.New(), Options: options})
	if err != nil {
		t.Fatal("invalid fixture configuration", err)
	}
	if err = d.Probe(t.Context(), c); err != nil {
		t.Fatal("list bucket prefix", err)
	}
	for _, purpose := range storage.Purposes() {
		key := purpose + "/" + identity.New()
		expected := "S3-compatible transfer\x00" + purpose
		if err = d.Put(t.Context(), c, key, fixtureFile(t, expected), storage.DefaultUploadLimit); err != nil {
			t.Fatal("upload", purpose, err)
		}
		dst := fixtureFile(t, "")
		if _, err = d.Get(t.Context(), c, key, dst, storage.DefaultUploadLimit); err != nil || readData(t, dst) != expected {
			t.Fatal("download", purpose, err)
		}
	}
	c.Options["secret_access_key"] += "-incorrect"
	if err = d.Probe(t.Context(), c); err == nil {
		t.Fatal("endpoint did not reject an invalid signature")
	}
}
