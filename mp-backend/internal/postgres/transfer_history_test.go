package postgres

import (
	"errors"
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

func TestTransferHistoryUsesLiveOwner(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, nil)
	member := discussionMember(t, repo, admin, "transfer.peer")
	operation, err := repo.BeginTransfer(ctx, admin, "export")
	if err != nil {
		t.Fatal(err)
	}
	initial, err := repo.TransferHistory(ctx, admin, 50, 0)
	if err != nil || len(initial) != 1 || initial[0].State != "running" || initial[0].FinishedAt != nil {
		t.Fatalf("pending operation: %+v, %v", initial, err)
	}
	if rows, err := repo.TransferHistory(ctx, member, 50, 0); !errors.Is(err, records.ErrForbidden) || len(rows) != 0 {
		t.Fatalf("unprivileged reader: %+v, %v", rows, err)
	}
	// Grant a second administrator in this disposable installation.
	if _, err := pool.Exec(ctx, "INSERT INTO "+administrators+"(user_id) VALUES($1)", member.SubjectID); err != nil {
		t.Fatal(err)
	}
	if err := repo.FinishTransfer(operation, admin, transfer.Totals{Objects: 1}, ""); err != nil {
		t.Fatal(err)
	}
	if rows, err := repo.TransferHistory(ctx, member, 50, 0); err != nil || len(rows) != 0 {
		t.Fatalf("different administrator: %+v, %v", rows, err)
	}
	rows, err := repo.TransferHistory(ctx, admin, 50, 0)
	if err != nil || len(rows) != 1 || rows[0].ID != initial[0].ID || rows[0].State != "succeeded" || rows[0].Objects != 1 || rows[0].FinishedAt == nil {
		t.Fatalf("completed operation: %+v, %v", rows, err)
	}
}
