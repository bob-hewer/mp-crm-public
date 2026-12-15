package transfer

import (
	"crypto/sha256"
	"fmt"
	"maps"
	"slices"
	"testing"

	"mpcrm/internal/core/records"
)

func TestLegacyAttachmentBinding(t *testing.T) {
	c := valuesCatalog(t)
	type obj = map[string]any
	record, author, id, note := records.NewID(), records.NewID(), records.NewID(), records.NewID()
	key := "mp_attachment/[\"" + id + "\"]"
	attachment := obj{"id": id, "field_key": "files", "object_id": "Invoice", "record_id": record, "author_id": author,
		"filename": "attachment.bin", "size": 3, "content": "YWJj", "checksum": fmt.Sprintf("%x", sha256.Sum256([]byte("abc")))}
	recordSection := entityJSON(obj{record: obj{"identity": obj{"id": record, "version": 1}, "values": obj{"files": []string{id}}, "relations": obj{}}})
	for _, tt := range []struct {
		name   string
		change obj
	}{
		{"valid", nil}, {"size", obj{"size": 4}}, {"missing size", obj{"size": nil}}, {"missing content", obj{"content": nil}},
		{"encoding", obj{"content": "Y*Jh"}}, {"digest", obj{"checksum": "wrong"}}, {"object", obj{"object_id": "Other"}},
		{"record", obj{"record_id": author}}, {"field", obj{"field_key": "other"}}, {"comment", obj{"field_key": nil}},
		{"id", obj{"id": record}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			v := maps.Clone(attachment)
			maps.Copy(v, tt.change)
			p := &RestorePlan{Sections: map[string][]byte{"records:Invoice": recordSection, "collaboration": entityJSON(obj{key: v})}}
			rows, err := p.RecordRows(c)
			if tt.change != nil {
				if issues := records.ValidationIssues(err); len(issues) != 1 || issues[0].Code != "legacy_attachment" {
					t.Fatal(err, issues)
				}
				return
			}
			if err != nil || len(p.Attachments) != 1 || len(p.Attachments[0].Files) != 1 || string(p.Attachments[0].Files[0].Content) != "abc" {
				t.Fatal(err, p.Attachments)
			}
			p.Attachments[0].Column[0] = note
			if got := rows[0].Data.Columns["files"].([]any); got[0] != note {
				t.Fatal("fresh storage ID not visible in record")
			}
		})
	}
	attachment["field_key"] = nil
	comment := obj{"id": note, "object_id": "Invoice", "record_id": record, "attachments": []string{id}}
	p := &RestorePlan{Sections: map[string][]byte{"collaboration": entityJSON(obj{key: attachment, "mp_record_comment/1": comment})}}
	if _, err := p.RecordRows(c); err != nil || len(p.Attachments) != 1 || p.Attachments[0].Comment != note {
		t.Fatal(err, p.Attachments)
	}
	for _, invalid := range []obj{
		{"mp_record_comment/1": comment},
		{key: attachment, "mp_record_comment/1": comment, "mp_record_comment/2": comment},
	} {
		p.Sections["collaboration"] = entityJSON(invalid)
		if _, err := p.RecordRows(c); err == nil {
			t.Fatal("accepted missing or repeated receipt")
		}
	}
	p.Sections["collaboration"] = entityJSON(obj{key: attachment})
	if _, err := p.RecordRows(c); err != nil || len(p.Attachments) > 0 || !slices.Contains(p.Warnings, "legacy_attachment") {
		t.Fatal("unbound source", err, p.Warnings)
	}
}
