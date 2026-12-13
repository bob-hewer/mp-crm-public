package storage

import (
	"errors"
	"strings"
	"testing"
	"unicode/utf8"

	"mpcrm/internal/core/records/identity"
)

func TestRecordBlobKey(t *testing.T) {
	recordID, fileID := identity.New(), identity.New()
	dir := "files/Заказы/Заказ № 1/"
	leaf := "Смета.итог - " + fileID + ".PDF"
	for _, tc := range []struct {
		field, variant string
		image          bool
		want           string
	}{
		{"files", "", false, "Вложения/Документы/" + leaf},
		{CommentField, "", false, "Вложения/Комментарии/" + leaf},
		{"photo", "", true, "Изображение/" + leaf},
		{"photo", "small", true, "Изображение/128 - " + fileID + ".png"},
		{"photo", "preview", true, "Изображение/512 - " + fileID + ".png"},
		{AvatarField, "", false, "Изображение/" + leaf},
		{AvatarField, "small", false, "Изображение/128 - " + fileID + ".png"},
	} {
		u := Upload{
			Target: Target{Object: "Order", RecordID: recordID, Field: tc.field, Name: "Смета.итог.PDF"},
			File:   File{Purpose: Files, ID: fileID}, Variant: tc.variant,
		}
		key, err := RecordBlobKey(u, RecordFolderBase(u.Object, "Заказы", "Заказ № 1"), "Документы", tc.image)
		if err != nil || key != dir+tc.want {
			t.Errorf("%s %s got %q with %v, want %q", tc.field, tc.variant, key, err, dir+tc.want)
		}
	}
}

func TestRecordBlobKeyPortableNames(t *testing.T) {
	u := Upload{
		Target: Target{Object: "Order", Field: "files", RecordID: identity.New()},
		File:   File{Purpose: Files, ID: identity.New()},
	}
	for _, tc := range []struct {
		object, title, field, name string
		want                       string
	}{
		{"", " \n .. ", " ? ", "без расширения",
			"Order/Без названия/Вложения/files/без расширения - " + u.File.ID},
		{"Заказы / 2026.", " № 1: покупка\t«A» ", "КП\\Счета. ", "План<1>|\"*?.txt",
			"Заказы 2026/№ 1 покупка «A»/Вложения/КП Счета/План 1 - " + u.File.ID + ".txt"},
		{"CON", "Договор", "lpt1.txt", "a.оченьдлинное",
			"_CON/Договор/Вложения/_lpt1.txt/a.оченьдлинное - " + u.File.ID},
		{"..", ":", "", "...",
			"Order/Без названия/Вложения/files/Файл - " + u.File.ID},
	} {
		u.Name = tc.name
		got, err := RecordBlobKey(u, RecordFolderBase(u.Object, tc.object, tc.title), tc.field, false)
		if err != nil || got != "files/"+tc.want {
			t.Errorf("name %q got %q with %v, want files/%s", u.Name, got, err, tc.want)
		}
	}
}

func TestRecordBlobKeyLimitsKeepDirectoriesAndIDs(t *testing.T) {
	long := strings.Repeat("Ё📦a", 100)
	u := Upload{
		Target: Target{Object: "Order", RecordID: identity.New(), Field: "files", Name: long + ".abcdefghijklmnop"},
		File:   File{Purpose: Files, ID: identity.New()},
	}
	key, err := RecordBlobKey(u, RecordFolderBase(u.Object, long, long), long, false)
	dir, leaf, valid := SplitBlobKey(key)
	if err != nil || len(key) > 511 || !utf8.ValidString(key) || !valid ||
		strings.Contains(dir, u.RecordID) || !strings.HasSuffix(leaf, " - "+u.File.ID+".abcdefghijklmnop") {
		t.Fatalf("invalid long key %q (%d bytes), %v", key, len(key), err)
	}
	u.Name = "a"
	u.File.ID = identity.New()
	second, err := RecordBlobKey(u, RecordFolderBase(u.Object, long, long), long, false)
	if err != nil || second != dir+"/a - "+u.File.ID {
		t.Errorf("short name changed the directory %q, %v", second, err)
	}
}

func TestRecordBlobKeyRejectsInvalidTarget(t *testing.T) {
	good := Upload{
		Target: Target{Object: "Order", RecordID: identity.New(), Field: "files", Name: "a.pdf"},
		File:   File{Purpose: Files, ID: identity.New()},
	}
	for _, mutate := range []func(*Upload){
		func(u *Upload) { u.RecordID = "" },
		func(u *Upload) { u.RecordID = "../" + u.RecordID },
		func(u *Upload) { u.File.ID = "00000000-0000-0000-0000-000000000000" },
		func(u *Upload) { u.File.Purpose = Backups },
		func(u *Upload) { u.Object = "" },
		func(u *Upload) { u.Field = "../files" },
		func(u *Upload) { u.Variant = "unknown" },
		func(u *Upload) { u.Variant = "preview" },
	} {
		u := good
		mutate(&u)
		if key, err := RecordBlobKey(u, RecordFolderBase(u.Object, "", ""), "", false); key != "" || !errors.Is(err, ErrInvalid) {
			t.Errorf("accepted invalid upload %+v with key %q, %v", u, key, err)
		}
	}
}
