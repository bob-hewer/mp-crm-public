package postgres

import (
	"context"
	"fmt"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	wf "mpcrm/internal/core/workflows"
)

type cancelDuringSend struct {
	scriptedDestination
	cancel func() error
}

func (d *cancelDuringSend) SendWorkflow(ctx context.Context, p access.Principal, dest, id string, payload wf.HTTPPayload) error {
	d.ids = append(d.ids, id)
	return d.cancel()
}

func TestWorkflowCancellationDuringDelivery(t *testing.T) {
	f := workflowDB(t)
	ctx := f.Context()
	transport := &cancelDuringSend{}
	f.RecordRepository = f.WithWorkflowTransport(transport)
	f.publish("notify", fmt.Sprintf(`{"label":"Notify","scope":"object","object":"Note","placements":["button"],"start":"post","nodes":{
 "post":{"kind":"http","destination":%q,"next":"done"},"done":{"kind":"end"}}}`, records.NewID()))
	input, err := f.StartWorkflow(ctx, f.admin, "notify", "run", wf.Input{}, "delivery")
	if err != nil {
		t.Fatal(err)
	}
	transport.cancel = func() error { return f.RespondWorkflow(ctx, f.admin, input.ID, "cancel", wf.Answer{}) }
	f.drain()
	run := f.run(input.ID)
	if run.Status != "cancelled" || len(run.History) != 3 || run.History[2].Status != "delivered" || run.History[2].Delivery != transport.ids[0] {
		t.Fatal("cancellation lost the external receipt", run)
	}
}

func TestWorkflowCompensatesOnlyAfterAnEffect(t *testing.T) {
	f := workflowDB(t)
	ctx := f.Context()
	f.publish("reverse", `{"label":"Reverse","object":"Note","scope":"object","start":"add","nodes":{
 "add":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"literal":"Reversed"}}}]}}}`)
	f.publish("make", `{"label":"Create","object":"Note","scope":"object","placements":["button"],"compensation":"reverse","start":"add","nodes":{
 "add":{"kind":"command","commands":[{"op":"create","object":"Note","values":{"name":{"literal":"Started"}}}],"next":"pause"},
 "pause":{"kind":"wait","seconds":3600,"next":"done"},"done":{"kind":"end"}}}`)
	for i := range 2 {
		input, err := f.StartWorkflow(ctx, f.admin, "make", "run", wf.Input{}, fmt.Sprint(i))
		if err != nil {
			t.Fatal(err)
		}
		if i == 1 {
			f.drain()
		}
		if err := f.RespondWorkflow(ctx, f.admin, input.ID, "cancel", wf.Answer{}); err != nil {
			t.Fatal(err)
		}
		f.drain()
		if rows := f.rows(); len(rows) != 2*i {
			t.Fatal("incorrect compensation", rows)
		}
	}
}
