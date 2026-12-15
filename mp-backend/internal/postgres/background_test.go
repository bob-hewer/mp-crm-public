package postgres

import "testing"

func TestSmallDefaultPoolCanRunTwoWorkflowQueuesAndServeBrowser(t *testing.T) {
	for _, tt := range []struct{ pool, slots int }{{4, 2}, {6, 4}, {16, 8}} {
		if got := backgroundSlots(tt.pool); got != tt.slots {
			t.Errorf("%d connections give %d background slots, want %d", tt.pool, got, tt.slots)
		}
	}
}
