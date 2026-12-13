package storage

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records/identity"
)

// Reserve 512 bytes and a separator for the connection root in an S3 key.
const maxRecordKeyBytes = 1024 - 512 - 1

// RecordFolderBase excludes any disambiguating suffix. The repository
// reserves the complete path once for all files of a record.
func RecordFolderBase(object, objectLabel, recordTitle string) string {
	return Files + "/" + recordPathPart(objectLabel, object, 80) + "/" + recordPathPart(recordTitle, "Без названия", 128)
}

// RecordBlobKey builds the destination for a bound upload. Directory budgets
// stay independent of the file name so all parts of one image share a folder.
func RecordBlobKey(u Upload, folder, fieldLabel string, image bool) (string, error) {
	if !identity.Valid(u.RecordID) || !identity.Valid(u.File.ID) || !metadata.ValidObjectKey(u.Object) ||
		u.File.Purpose != "" && u.File.Purpose != Files {
		return "", ErrInvalid
	}
	if u.Field != CommentField && u.Field != AvatarField && !metadata.ValidResourceKey(u.Field) {
		return "", ErrInvalid
	}
	if !ValidRecordFolder(folder) {
		return "", ErrInvalid
	}
	dir := folder + "/"
	name := strings.TrimSpace(u.Name)
	if u.Field == AvatarField || image {
		dir += "Изображение/"
		switch u.Variant {
		case "":
		case "small":
			name = "128.png"
		case "preview":
			name = "512.png"
		default:
			return "", ErrInvalid
		}
	} else {
		if u.Variant != "" {
			return "", ErrInvalid
		}
		field := "Комментарии"
		if u.Field != CommentField {
			field = recordPathPart(fieldLabel, u.Field, 80)
		}
		dir += "Вложения/" + field + "/"
	}

	suffix := " - " + u.File.ID
	if i := strings.LastIndexByte(name, '.'); i > 0 && validBlobExtension(name[i+1:]) {
		suffix += name[i:]
		name = name[:i]
	}
	limit := min(255, maxRecordKeyBytes-len(dir)) - len(suffix)
	if limit < len("Файл") {
		return "", ErrInvalid
	}
	file := File{ID: u.File.ID, Purpose: Files, FolderID: u.RecordID, BlobKey: dir + recordPathPart(name, "Файл", limit) + suffix}
	if !file.ValidBlobKey() {
		return "", ErrInvalid
	}
	return file.BlobKey, nil
}

// Device names remain reserved on Windows even with an extension.
var reservedDeviceName = regexp.MustCompile(`(?i)^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(COM|LPT)[1-9¹²³])( *\.|$)`)

func recordPathPart(label, fallback string, limit int) string {
	var b strings.Builder
	space := false
	for _, r := range label {
		if b.Len() >= limit {
			break
		}
		if r == utf8.RuneError || !unicode.IsGraphic(r) || unicode.IsSpace(r) || strings.ContainsRune(`/\<>:"|?*`, r) {
			space = b.Len() > 0
			continue
		}
		if b.Len() == 0 && r == '.' {
			continue
		}
		if space {
			b.WriteByte(' ')
			space = false
		}
		b.WriteRune(r)
	}
	part := strings.TrimRight(b.String(), " .")
	if part == "" {
		part = fallback
	}
	if reservedDeviceName.MatchString(part) {
		part = "_" + part
	}
	if len(part) > limit {
		for !utf8.RuneStart(part[limit]) {
			limit--
		}
		part = strings.TrimRight(part[:limit], " .")
	}
	return part
}
