package storagepg

import (
	"context"

	"mpcrm/internal/core/storage"
)

// SwitchPlacement runs in the same transaction that redirects the upload's
// cleanup receipt. A repair already in flight must finish before the switch.
func SwitchPlacement(ctx context.Context, tx Transaction, f storage.File, nextKey, folderID string) error {
	next := f
	next.BlobKey = nextKey
	next.FolderID = folderID
	if nextKey == "" || f.BlobKey == "" || !next.ValidBlobKey() || !f.ValidBlobKey() || nextKey == f.BlobKey {
		return storage.ErrInvalid
	}
	previous, err := getStoredFile(tx.QueryRow(ctx, fileSelect+` FOR UPDATE`, f.ID))
	if err != nil {
		return err
	}
	if previous.FolderID != f.FolderID || previous.BlobKey != f.BlobKey || previous.Purpose != storage.Files || previous.Size != f.Size || previous.SHA256 != f.SHA256 ||
		previous.PrimaryID != f.PrimaryID || previous.ReplicaID != f.ReplicaID {
		return storage.ErrConflict
	}
	// The verification covers the new key on every destination. A read
	// failure recorded against the old key can no longer require repair.
	if !previous.PrimaryReady || (previous.ReplicaID != "" && !previous.ReplicaReady) {
		if err := clearFileRepairs(ctx, tx, previous); err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, `UPDATE mpcrm_filestore.files SET blob_key=$2,folder_id=$3,primary_ready=true,replica_ready=(replica_id IS NOT NULL) WHERE id=$1`, f.ID, nextKey, folderID)
	return err
}
