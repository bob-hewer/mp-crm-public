package integrations

import "testing"

func TestDeliveryRetainsDistinctFailureIDs(t *testing.T) {
	d := Delivery{ID: "77a319e6-c121-48da-a213-e91af3e432ac", State: "delivered", Attempts: []DeliveryAttempt{{RetryCount: 0}, {RetryCount: 1, Status: 503}, {RetryCount: 2, Status: 200}}}
	d.Report()
	id := d.Attempts[0].Diagnostic.EventID
	d.Report()
	if id != d.Attempts[0].Diagnostic.EventID || id == d.Attempts[1].Diagnostic.EventID || d.Attempts[2].Diagnostic != nil {
		t.Fatalf("%+v", d)
	}
}
