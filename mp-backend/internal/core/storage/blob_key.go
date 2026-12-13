package storage

import (
	"strings"

	"mpcrm/internal/core/records/identity"
)

func blobKey(f File) string {
	if f.BlobKey != "" {
		return f.BlobKey
	}
	return f.Purpose + "/" + f.ID
}

func (f File) ValidBlobKey() bool {
	if !identity.Valid(f.ID) || !ValidPurpose(f.Purpose) {
		return false
	}
	if f.BlobKey == "" {
		return f.FolderID == ""
	}
	if f.Purpose != Files || !strings.HasPrefix(f.BlobKey, Files+"/") {
		return false
	}
	dir, leaf, ok := SplitBlobKey(f.BlobKey)
	if f.FolderID != "" && (!identity.Valid(f.FolderID) || strings.Count(dir, "/") < 3) {
		return false
	}
	return ok && (leaf == f.ID || namedID(leaf, true) == f.ID)
}

// SplitBlobKey checks the original segments before any path normalization.
// A local driver must open each directory separately under its trusted root.
func SplitBlobKey(key string) (directory, leaf string, ok bool) {
	i := strings.LastIndexByte(key, '/')
	if i <= 0 || len(key) > 1024 {
		return "", "", false
	}
	directory, leaf = key[:i], key[i+1:]
	if ValidPurpose(directory) || directory == "files/_staged" {
		return directory, leaf, identity.Valid(leaf)
	}
	parts := strings.Split(directory, "/")
	if parts[0] != Files || namedID(leaf, true) == "" {
		return "", "", false
	}
	if !(len(parts) == 4 && parts[3] == "Изображение" || len(parts) == 5 && parts[3] == "Вложения") {
		return "", "", false
	}
	for _, part := range append(parts[1:], leaf) {
		if !validPathComponent(part) {
			return "", "", false
		}
	}
	return directory, leaf, true
}

func namedID(name string, extension bool) string {
	i := strings.LastIndex(name, " - ")
	if i <= 0 {
		return ""
	}
	id := name[i+3:]
	if extension {
		if base, ext, ok := strings.Cut(id, "."); ok {
			if !validBlobExtension(ext) {
				return ""
			}
			id = base
		}
	}
	if !identity.Valid(id) {
		return ""
	}
	return id
}

func validBlobExtension(ext string) bool {
	if len(ext) == 0 || len(ext) > 16 {
		return false
	}
	for _, r := range ext {
		if !(r >= '0' && r <= '9' || r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z') {
			return false
		}
	}
	return true
}
