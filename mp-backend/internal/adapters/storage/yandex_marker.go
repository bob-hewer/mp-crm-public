package storageadapter

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"path"
	"strings"
	"time"

	"mpcrm/internal/core/storage"
)

func (YandexDisk) EnsureRecordFolder(ctx context.Context, c storage.Config, folder, recordID string) error {
	return (diskClient{}).changeRecordMarker(ctx, c, folder, recordID, false)
}

func (YandexDisk) RemoveRecordMarker(ctx context.Context, c storage.Config, folder, recordID string) error {
	return (diskClient{}).changeRecordMarker(ctx, c, folder, recordID, true)
}

func (YandexDisk) FindMarkedFolder(ctx context.Context, c storage.Config, parent, recordID, expected string) (string, error) {
	return (diskClient{}).findMarkedFolder(ctx, c, parent, recordID, expected)
}

func (d diskClient) findMarkedFolder(ctx context.Context, c storage.Config, parent, recordID, expected string) (string, error) {
	return findMarkedFolder(ctx, (YandexDisk{}).Validate(c), parent, recordID, expected,
		func(ctx context.Context, visit func(string) error) error {
			return d.visitRecordFolders(ctx, c, parent, visit)
		},
		func(ctx context.Context, folder string) (string, error) {
			id, _, err := d.readRecordMarker(ctx, c, folder)
			return id, err
		})
}

// Match the downloaded bytes to the metadata snapshot before using its
// MD5 as the provider's conditional deletion token.
func (d diskClient) readRecordMarker(ctx context.Context, c storage.Config, folder string) (string, string, error) {
	key := folder + "/" + storage.RecordMarkerName
	status, doc, err := d.info(ctx, c, "disk:/"+path.Join(c.Root, key), "type,size,sha256,md5")
	if err != nil {
		return "", "", err
	}
	if status == http.StatusNotFound {
		return "", "", storage.ErrNotFound
	}
	if status != http.StatusOK {
		return "", "", storage.ErrUnavailable
	}
	if doc["type"] == "dir" {
		return "", "", storage.ErrConflict
	}
	size, _ := doc["size"].(json.Number)
	n, err := size.Int64()
	if doc["type"] != "file" || err != nil || n < 0 {
		return "", "", storage.ErrUnavailable
	}
	if n > storage.MaxRecordMarkerBytes {
		return "", "", storage.ErrConflict
	}
	var data bytes.Buffer
	if err := d.get(ctx, c, key, &data, storage.MaxRecordMarkerBytes); err != nil {
		if errors.Is(err, storage.ErrTooLarge) {
			return "", "", storage.ErrConflict
		}
		return "", "", storage.ErrUnavailable
	}
	hash := sha256.Sum256(data.Bytes())
	digest, _ := doc["sha256"].(string)
	if int64(data.Len()) != n || !strings.EqualFold(digest, hex.EncodeToString(hash[:])) {
		return "", "", storage.ErrUnavailable
	}
	id, err := storage.ParseRecordMarker(data.Bytes())
	if err != nil {
		return "", "", storage.ErrConflict
	}
	token, _ := doc["md5"].(string)
	return id, token, nil
}

func (d diskClient) changeRecordMarker(ctx context.Context, c storage.Config, folder, recordID string, remove bool) error {
	if err := checkMarkerArgs((YandexDisk{}).Validate(c), folder, recordID); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	release, err := remoteMarkers.acquire(ctx, (YandexDisk{}).Destination(c)+"/"+folder)
	if err != nil {
		return err
	}
	defer release()
	c, err = d.verifyAccount(ctx, c)
	if err != nil {
		return err
	}

	dir := path.Join(c.Root, folder)
	target := "disk:/" + dir + "/" + storage.RecordMarkerName
	id, digest, err := d.readRecordMarker(ctx, c, folder)
	if err == nil {
		if id != recordID {
			return storage.ErrConflict
		}
		if remove {
			return d.removeDiskFile(ctx, c, target, digest)
		}
		return nil
	}
	if !errors.Is(err, storage.ErrNotFound) {
		return err
	}
	if remove {
		return nil
	}
	if err := d.ensureEmptyRecordFolder(ctx, c, dir); err != nil {
		return err
	}
	// The folder can change between listing it and obtaining the upload
	// link. Ask Disk for create-only semantics and read back the winner.
	if err := d.createRecordMarker(ctx, c, target, recordID); err != nil && !errors.Is(err, storage.ErrConflict) {
		return err
	}
	id, _, err = d.readRecordMarker(ctx, c, folder)
	if errors.Is(err, storage.ErrNotFound) {
		return storage.ErrUnavailable
	}
	if err != nil {
		return err
	}
	if id != recordID {
		return storage.ErrConflict
	}
	return nil
}

func (d diskClient) ensureEmptyRecordFolder(ctx context.Context, c storage.Config, dir string) error {
	const fields = "type,_embedded.total"
	status, doc, err := d.info(ctx, c, "disk:/"+dir, fields)
	if err == nil && status == http.StatusNotFound {
		if err := d.ensureDirectories(ctx, c, dir); err != nil {
			return err
		}
		status, doc, err = d.info(ctx, c, "disk:/"+dir, fields)
	}
	if err != nil || status != http.StatusOK {
		return storage.ErrUnavailable
	}
	if doc["type"] == "file" {
		return storage.ErrConflict
	}
	page, _ := doc["_embedded"].(map[string]any)
	total, _ := page["total"].(json.Number)
	n, err := total.Int64()
	if doc["type"] != "dir" || err != nil || n < 0 {
		return storage.ErrUnavailable
	}
	if n != 0 {
		return storage.ErrConflict
	}
	return nil
}

func (d diskClient) createRecordMarker(ctx context.Context, c storage.Config, target, recordID string) error {
	link, err := d.link(ctx, c, target, http.MethodPut, false)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, link, bytes.NewReader(storage.RecordMarker(recordID)))
	if err != nil {
		return storage.ErrUnavailable
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := d.transfer(req)
	if err != nil {
		return storage.ErrUnavailable
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK, http.StatusCreated, http.StatusAccepted:
		return nil
	case http.StatusConflict:
		return storage.ErrConflict
	default:
		return storage.ErrUnavailable
	}
}
