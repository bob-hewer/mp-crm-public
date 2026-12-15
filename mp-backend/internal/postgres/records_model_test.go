package postgres

import (
	"fmt"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

// A fresh repository must not enumerate or copy the installation's unrelated
// definitions while serving its first record transaction.
func TestFirstRecordLookupUsesSharedPublicationBindings(t *testing.T) {
	files := fstest.MapFS{}
	for i := range 32 {
		files[fmt.Sprintf("definition/objects/Unrelated%d.json", i)] = &fstest.MapFile{Data: []byte(`{}`)}
	}
	c, err := metadata.Load(resources.Factory(), files)
	if err != nil {
		t.Fatal(err)
	}
	s := &Service{}
	snapshot := func() *metadata.Catalog { return c }
	var readers [3]*RecordRepository
	for i := range readers {
		readers[i] = s.Records(snapshot)
	}
	var model *recordModel
	index := 0
	allocs := testing.AllocsPerRun(len(readers)-1, func() {
		got := readers[index].modelFor(c)
		if got == nil || index > 0 && got != model {
			t.Errorf("first request built a private model for repository %d", index)
		}
		model = got
		index++
	})
	if allocs != 0 {
		t.Errorf("looking up prepared publication allocated %.0f times", allocs)
	}
}
