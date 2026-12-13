package storage

import (
	"strings"
	"testing"

	"mpcrm/internal/core/records/identity"
)

func TestPlacementKey(t *testing.T) {
	id, record := identity.New(), identity.New()
	dir := "files/Заказы/Заказ № 1 - " + record + "/Вложения/Файлы"
	leaf := "quote - " + id + ".pdf"
	f := File{Purpose: Files, ID: id}
	if !f.ValidBlobKey() || blobKey(f) != "files/"+id {
		t.Fatal("flat files must stay accessible")
	}
	for _, key := range []string{"files/_staged/" + id, dir + "/" + leaf} {
		f.BlobKey = key
		parent, name, ok := SplitBlobKey(key)
		if !ok || parent+"/"+name != key || !f.ValidBlobKey() || blobKey(f) != key {
			t.Error(key)
		}
	}
	for _, key := range []string{"files/_staged/" + record, dir + "/quote - " + record + ".pdf", "logs/" + id} {
		f.BlobKey = key
		if f.ValidBlobKey() {
			t.Error("wrong file", key)
		}
	}
	for _, key := range []string{"/files/" + id, "files//" + id, "files/_staged/../" + id, dir + "/quote.pdf", dir + "/../" + leaf, dir + "/quote - " + id + ".pdf/extra", strings.Replace(dir, "Заказы", "..", 1) + "/" + leaf, strings.Replace(dir, "files", "logs", 1) + "/" + leaf, strings.Replace(dir, record, "", 1) + "/" + leaf} {
		if _, _, ok := SplitBlobKey(key); ok {
			t.Error("bad key", key)
		}
	}
}
